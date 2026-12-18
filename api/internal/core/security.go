package core

import (
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"
)

var b64 = base64.RawURLEncoding

// ---------- Passwords (PBKDF2-SHA256) ----------

func HashPassword(password string, iterations int) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key, err := pbkdf2.Key(sha256.New, password, salt, iterations, 32)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("pbkdf2_sha256$%d$%s$%s", iterations, b64.EncodeToString(salt), b64.EncodeToString(key)), nil
}

func VerifyPassword(password, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 4 || parts[0] != "pbkdf2_sha256" {
		return false
	}
	iter, err := strconv.Atoi(parts[1])
	if err != nil {
		return false
	}
	salt, err1 := b64.DecodeString(parts[2])
	want, err2 := b64.DecodeString(parts[3])
	if err1 != nil || err2 != nil {
		return false
	}
	got, err := pbkdf2.Key(sha256.New, password, salt, iter, len(want))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(got, want) == 1
}

// ---------- JWT (HS256) ----------

type claims struct {
	Sub string `json:"sub"`
	Iat int64  `json:"iat"`
	Exp int64  `json:"exp"`
}

const tokenTTL = 30 * 24 * time.Hour

func SignJWT(secret, userID string) (string, error) {
	header := b64.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	now := time.Now()
	payload, err := json.Marshal(claims{Sub: userID, Iat: now.Unix(), Exp: now.Add(tokenTTL).Unix()})
	if err != nil {
		return "", err
	}
	unsigned := header + "." + b64.EncodeToString(payload)
	return unsigned + "." + b64.EncodeToString(hmacSHA256(secret, unsigned)), nil
}

func VerifyJWT(secret, token string) (string, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return "", errors.New("token malformado")
	}
	sig, err := b64.DecodeString(parts[2])
	if err != nil || !hmac.Equal(sig, hmacSHA256(secret, parts[0]+"."+parts[1])) {
		return "", errors.New("assinatura inválida")
	}
	raw, err := b64.DecodeString(parts[1])
	if err != nil {
		return "", errors.New("payload inválido")
	}
	var c claims
	if err := json.Unmarshal(raw, &c); err != nil {
		return "", errors.New("payload inválido")
	}
	if time.Now().Unix() > c.Exp {
		return "", errors.New("token expirado")
	}
	return c.Sub, nil
}

func hmacSHA256(secret, msg string) []byte {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(msg))
	return m.Sum(nil)
}

// ---------- Signed file URLs ----------

func SignFile(secret, key string, exp int64) string {
	return hex.EncodeToString(hmacSHA256(secret, "file|"+key+"|"+strconv.FormatInt(exp, 10)))
}

// SignedFileURL devolve um link temporário para baixar um arquivo pela API.
//
// A validade é arredondada para cima em blocos de 1 hora: quem pede o link várias vezes dentro
// da mesma hora recebe exatamente a mesma URL, então o cache HTTP do app e do navegador funciona
// (um link novo a cada pedido obrigaria a baixar o mesmo áudio de novo).
func SignedFileURL(base, secret, key string, ttl time.Duration) string {
	const bucket = int64(3600)
	exp := time.Now().Add(ttl).Unix()
	exp += bucket - exp%bucket
	q := url.Values{}
	q.Set("exp", strconv.FormatInt(exp, 10))
	q.Set("sig", SignFile(secret, key, exp))
	return base + "/v1/files/" + key + "?" + q.Encode()
}

func VerifyFileSig(secret, key, expStr, sig string) bool {
	exp, err := strconv.ParseInt(expStr, 10, 64)
	if err != nil || time.Now().Unix() > exp {
		return false
	}
	return hmac.Equal([]byte(sig), []byte(SignFile(secret, key, exp)))
}

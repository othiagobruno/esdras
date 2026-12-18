package core

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestPassword(t *testing.T) {
	h, err := HashPassword("segredo123", 1000)
	if err != nil {
		t.Fatal(err)
	}
	if !VerifyPassword("segredo123", h) {
		t.Fatal("senha correta rejeitada")
	}
	if VerifyPassword("errada", h) {
		t.Fatal("senha errada aceita")
	}
}

func TestJWT(t *testing.T) {
	tok, err := SignJWT("s3cr3t", "user-1")
	if err != nil {
		t.Fatal(err)
	}
	sub, err := VerifyJWT("s3cr3t", tok)
	if err != nil || sub != "user-1" {
		t.Fatalf("got %q %v", sub, err)
	}
	if _, err := VerifyJWT("outro", tok); err == nil {
		t.Fatal("assinatura com segredo errado aceita")
	}
	parts := strings.Split(tok, ".")
	if _, err := VerifyJWT("s3cr3t", parts[0]+"."+b64.EncodeToString([]byte(`{"sub":"admin","exp":9999999999}`))+"."+parts[2]); err == nil {
		t.Fatal("payload adulterado aceito")
	}
}

func TestFileSignature(t *testing.T) {
	u := SignedFileURL("https://x", "k", "stems/a/vocals.mp3", time.Hour)
	if !strings.HasPrefix(u, "https://x/v1/files/stems/a/vocals.mp3?") {
		t.Fatal(u)
	}
	exp := time.Now().Add(time.Hour).Unix()
	sig := SignFile("k", "stems/a/vocals.mp3", exp)
	if !VerifyFileSig("k", "stems/a/vocals.mp3", itoa(exp), sig) {
		t.Fatal("assinatura válida rejeitada")
	}
	if VerifyFileSig("k", "stems/b/vocals.mp3", itoa(exp), sig) {
		t.Fatal("chave diferente aceita")
	}
	old := time.Now().Add(-time.Minute).Unix()
	if VerifyFileSig("k", "x", itoa(old), SignFile("k", "x", old)) {
		t.Fatal("link expirado aceito")
	}
}

func TestFileURLIsStable(t *testing.T) {
	a := SignedFileURL("https://x", "k", "stems/a/vocals.mp3", time.Hour)
	b := SignedFileURL("https://x", "k", "stems/a/vocals.mp3", time.Hour)
	if a != b {
		t.Fatalf("o link deveria ser o mesmo dentro da hora:\n%s\n%s", a, b)
	}
}

func itoa(v int64) string { b, _ := json.Marshal(v); return string(b) }

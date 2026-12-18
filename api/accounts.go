package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/mail"
	"strings"
	"time"

	"github.com/esdras/esdras-api/internal/core"
)

// Contas com e-mail e senha usando o Firebase Authentication (API REST do Identity Toolkit).
// O app nunca precisa do SDK do Firebase: manda e-mail/senha para cá, a API fala com o
// Google por HTTPS e, com o resultado, vincula a biblioteca do aparelho à conta.

const identityToolkit = "https://identitytoolkit.googleapis.com/v1/accounts:"

type firebaseUser struct {
	LocalID string `json:"localId"`
	Email   string `json:"email"`
}

func (a *App) firebaseCall(ctx context.Context, method string, body any, out any) error {
	cfg := a.cfg
	if cfg.FirebaseAPIKey == "" {
		return &apiError{Status: http.StatusServiceUnavailable, Code: "accounts_unavailable", Message: "O login com e-mail ainda não está configurado no servidor."}
	}
	b, _ := json.Marshal(body)
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, identityToolkit+method+"?key="+cfg.FirebaseAPIKey, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := a.http.Do(req)
	if err != nil {
		log.Printf("firebase: %v", err)
		return &apiError{Status: http.StatusServiceUnavailable, Code: "auth_error", Message: "Não foi possível entrar agora. Tente novamente."}
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode >= 300 {
		var e struct {
			Error struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		_ = json.Unmarshal(data, &e)
		return firebaseError(e.Error.Message)
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}

func firebaseError(code string) error {
	c := strings.SplitN(code, " ", 2)[0]
	msg := map[string]string{
		"EMAIL_EXISTS":                "Já existe uma conta com este e-mail. Use “Entrar”.",
		"EMAIL_NOT_FOUND":             "E-mail ou senha incorretos.",
		"INVALID_PASSWORD":            "E-mail ou senha incorretos.",
		"INVALID_LOGIN_CREDENTIALS":   "E-mail ou senha incorretos.",
		"INVALID_EMAIL":               "E-mail inválido.",
		"MISSING_PASSWORD":            "Digite a senha.",
		"WEAK_PASSWORD":               "A senha precisa ter pelo menos 6 caracteres.",
		"TOO_MANY_ATTEMPTS_TRY_LATER": "Muitas tentativas. Espere alguns minutos e tente de novo.",
		"USER_DISABLED":               "Esta conta foi desativada.",
		"OPERATION_NOT_ALLOWED":       "O login com e-mail e senha está desativado no Firebase.",
		"CONFIGURATION_NOT_FOUND":     "O login com e-mail e senha ainda não foi ativado no Firebase.",
	}[c]
	if msg == "" {
		log.Printf("firebase: %s", code)
		return &apiError{Status: http.StatusServiceUnavailable, Code: "auth_error", Message: "Não foi possível entrar agora. Tente novamente."}
	}
	status := http.StatusBadRequest
	if c == "EMAIL_NOT_FOUND" || c == "INVALID_PASSWORD" || c == "INVALID_LOGIN_CREDENTIALS" {
		status = http.StatusUnauthorized
	}
	return &apiError{Status: status, Code: "auth_" + strings.ToLower(c), Message: msg}
}

// POST /v1/auth/login {email, password, mode: "signin"|"signup", deviceId}
// Exige a sessão do aparelho: as músicas dele passam para a conta.
func (a *App) accountLogin(w http.ResponseWriter, r *http.Request) error {
	cfg := a.cfg
	cur := currentUser(r)
	var in struct {
		Email    string `json:"email"`
		Password string `json:"password"`
		Mode     string `json:"mode"`
		DeviceID string `json:"deviceId"`
		Name     string `json:"name"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	in.Email = strings.ToLower(strings.TrimSpace(in.Email))
	if _, err := mail.ParseAddress(in.Email); err != nil || len(in.Email) > 200 {
		return errBadRequest("E-mail inválido.")
	}
	if len(in.Password) < 6 || len(in.Password) > 200 {
		return errBadRequest("A senha precisa ter pelo menos 6 caracteres.")
	}
	if len(in.DeviceID) < 32 || len(in.DeviceID) > 128 {
		return errBadRequest("identificador do aparelho inválido")
	}
	// o ID do aparelho precisa ser o mesmo da sessão atual
	handle := deviceHandle(in.DeviceID)
	if dev, err := a.store.UserByDevice(r.Context(), handle); err != nil {
		return err
	} else if dev == nil || dev.ID != cur.ID {
		return errUnauthorized("sessão do aparelho inválida")
	}

	method := "signInWithPassword"
	if in.Mode == "signup" {
		method = "signUp"
	}
	var fu firebaseUser
	if err := a.firebaseCall(r.Context(), method, map[string]any{"email": in.Email, "password": in.Password, "returnSecureToken": true}, &fu); err != nil {
		return err
	}
	if fu.LocalID == "" {
		return errInternal(errString("firebase sem localId"))
	}
	if fu.Email == "" {
		fu.Email = in.Email
	}

	account, err := a.store.UserByFirebaseUID(r.Context(), fu.LocalID)
	if err != nil {
		return err
	}
	switch {
	case account == nil && cur.FirebaseUID == "":
		// primeira vez: o próprio usuário do aparelho vira a conta (mantém a biblioteca)
		if err := a.store.AttachAccount(r.Context(), cur.ID, fu.LocalID, fu.Email); err != nil {
			return err
		}
		account = cur
		account.FirebaseUID, account.AccountEmail = fu.LocalID, fu.Email
		if n := truncate(strings.TrimSpace(in.Name), 80); n != "" {
			account.Name = n
			_ = a.store.UpdateUser(r.Context(), account)
		}
	case account == nil:
		// o aparelho está em outra conta: cria a nova conta vazia
		account = &User{ID: newID(), Name: nameOr(in.Name, "Músico"), Email: "account:" + fu.LocalID, CreatedAt: nowMs(), FirebaseUID: fu.LocalID, AccountEmail: fu.Email}
		if err := a.store.CreateUser(r.Context(), account); err != nil {
			return err
		}
		if err := a.store.AttachAccount(r.Context(), account.ID, fu.LocalID, fu.Email); err != nil {
			return err
		}
	case account.ID != cur.ID && cur.FirebaseUID == "":
		// conta já existe (outro aparelho): traz as músicas deste aparelho para ela
		if err := a.store.MoveSongs(r.Context(), cur.ID, account.ID); err != nil {
			return err
		}
		_ = a.store.DeleteUser(r.Context(), cur.ID)
	}
	if err := a.store.LinkDevice(r.Context(), handle, account.ID); err != nil {
		return err
	}
	token, err := core.SignJWT(cfg.JWTSecret, account.ID)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, authResponse{Token: token, User: account})
	return nil
}

// POST /v1/auth/reset {email} — e-mail de redefinição de senha (sempre responde ok).
func (a *App) accountReset(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Email string `json:"email"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	in.Email = strings.ToLower(strings.TrimSpace(in.Email))
	if _, err := mail.ParseAddress(in.Email); err != nil {
		return errBadRequest("E-mail inválido.")
	}
	err := a.firebaseCall(r.Context(), "sendOobCode", map[string]any{"requestType": "PASSWORD_RESET", "email": in.Email}, nil)
	var ae *apiError
	if err != nil && !(errors.As(err, &ae) && ae.Code == "auth_email_not_found") {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

func nameOr(n, def string) string {
	if n = truncate(strings.TrimSpace(n), 80); n != "" {
		return n
	}
	return def
}

package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/esdras/esdras-api/internal/core"
)

type ctxKey string

const userKey ctxKey = "user"

func currentUser(r *http.Request) *User { return r.Context().Value(userKey).(*User) }

// auth requires a valid Bearer token and loads the user into the request context.
func (a *App) auth(next handlerFunc) handlerFunc {
	return func(w http.ResponseWriter, r *http.Request) error {
		cfg := loadConfig()
		if cfg.JWTSecret == "" {
			return errInternal(errString("JWT_SECRET não configurado"))
		}
		h := r.Header.Get("Authorization")
		token, ok := strings.CutPrefix(h, "Bearer ")
		if !ok || token == "" {
			return errUnauthorized("faça login para continuar")
		}
		uid, err := core.VerifyJWT(cfg.JWTSecret, token)
		if err != nil {
			return errUnauthorized("sessão inválida ou expirada")
		}
		u, err := a.store.UserByID(r.Context(), uid)
		if err != nil {
			return err
		}
		if u == nil {
			return errUnauthorized("usuário não encontrado")
		}
		return next(w, r.WithContext(context.WithValue(r.Context(), userKey, u)))
	}
}

func deviceHandle(deviceID string) string {
	sum := sha256.Sum256([]byte("device|" + strings.TrimSpace(deviceID)))
	return "device:" + hex.EncodeToString(sum[:])
}

type errString string

func (e errString) Error() string { return string(e) }

type authResponse struct {
	Token string `json:"token"`
	User  *User  `json:"user"`
}

// POST /v1/session {deviceId}
// O app não tem login: cada aparelho gera um ID aleatório secreto (guardado no SecureStore)
// e troca esse ID por um token de sessão. O servidor guarda só o hash do ID.
func (a *App) session(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		DeviceID string `json:"deviceId"`
		Name     string `json:"name"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	in.DeviceID = strings.TrimSpace(in.DeviceID)
	if len(in.DeviceID) < 32 || len(in.DeviceID) > 128 {
		return errBadRequest("identificador do aparelho inválido")
	}
	cfg := loadConfig()
	if cfg.JWTSecret == "" {
		return errInternal(errString("JWT_SECRET não configurado"))
	}
	handle := deviceHandle(in.DeviceID)
	u, err := a.store.UserByDevice(r.Context(), handle)
	if err != nil {
		return err
	}
	status := http.StatusOK
	if u == nil {
		name := truncate(strings.TrimSpace(in.Name), 80)
		if name == "" {
			name = "Músico"
		}
		u = &User{ID: newID(), Name: name, Email: handle, PasswordHash: "", CreatedAt: nowMs()}
		if err := a.store.CreateUser(r.Context(), u); err != nil {
			return err
		}
		status = http.StatusCreated
	}
	token, err := core.SignJWT(cfg.JWTSecret, u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, status, authResponse{Token: token, User: u})
	return nil
}

func (a *App) me(w http.ResponseWriter, r *http.Request) error {
	writeJSON(w, http.StatusOK, map[string]any{"user": currentUser(r)})
	return nil
}

func (a *App) updateMe(w http.ResponseWriter, r *http.Request) error {
	u := currentUser(r)
	var in struct {
		Name *string `json:"name"`
	}
	if err := readJSON(r, &in); err != nil {
		return err
	}
	if in.Name != nil {
		n := strings.TrimSpace(*in.Name)
		if n == "" || utf8.RuneCountInString(n) > 80 {
			return errBadRequest("nome inválido")
		}
		u.Name = n
	}
	if err := a.store.UpdateUser(r.Context(), u); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"user": u})
	return nil
}

func (a *App) deleteMe(w http.ResponseWriter, r *http.Request) error {
	u := currentUser(r)
	songs, err := a.store.SongsByUser(r.Context(), u.ID)
	if err != nil {
		return err
	}
	for _, s := range songs {
		a.removeSongFiles(r.Context(), s)
	}
	if err := a.store.DeleteUser(r.Context(), u.ID); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

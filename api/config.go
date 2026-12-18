package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Config é lida uma vez na partida, das variáveis de ambiente.
type Config struct {
	Port    string
	DataDir string // banco (esdras.db) e arquivos (files/) — monte um volume aqui

	JWTSecret     string // assina tokens de sessão
	SigningSecret string // assina os links dos arquivos
	InternalToken string // autentica a API nos serviços de mídia e separação

	PublicBaseURL   string // URL pública da API (links devolvidos ao app); vazio = host do pedido
	InternalBaseURL string // URL da API na rede privada (mídia e separador baixam por ela)
	MediaURL        string // serviço yt-dlp/ffmpeg
	SeparatorURL    string // serviço Demucs

	Separator      string // "demucs" (serviço separador) ou "mock" (só desenvolvimento)
	DemucsModel    string
	FirebaseAPIKey string // chave Web do projeto Firebase (login com e-mail e senha)
	MaxUploadMB    int

	// Quantos trabalhos rodam ao mesmo tempo. O padrão é o mínimo: o servidor é compartilhado.
	DownloadConcurrency int
	SeparateConcurrency int
	RenderConcurrency   int
	RenderStems         int // faixas de um mesmo tom renderizadas em paralelo
	DownloadMaxAttempts int
	MaxDurationSec      int
	RenderTTLDays       int // renderizações (tom/mix) sem uso por este tempo são apagadas
}

func getenv(name, def string) string {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return def
	}
	return v
}

func getenvInt(name string, def int) int {
	v, err := strconv.Atoi(getenv(name, ""))
	if err != nil || v <= 0 {
		return def
	}
	return v
}

func loadConfig() (Config, error) {
	c := Config{
		Port:                getenv("PORT", "8080"),
		DataDir:             getenv("DATA_DIR", "./data"),
		JWTSecret:           getenv("JWT_SECRET", ""),
		SigningSecret:       getenv("SIGNING_SECRET", ""),
		InternalToken:       getenv("INTERNAL_TOKEN", ""),
		PublicBaseURL:       strings.TrimRight(getenv("PUBLIC_BASE_URL", ""), "/"),
		InternalBaseURL:     strings.TrimRight(getenv("INTERNAL_BASE_URL", ""), "/"),
		MediaURL:            strings.TrimRight(getenv("MEDIA_URL", ""), "/"),
		SeparatorURL:        strings.TrimRight(getenv("SEPARATOR_URL", ""), "/"),
		Separator:           getenv("SEPARATOR", "demucs"),
		DemucsModel:         getenv("DEMUCS_MODEL", "htdemucs_6s"),
		FirebaseAPIKey:      getenv("FIREBASE_API_KEY", ""),
		MaxUploadMB:         getenvInt("MAX_UPLOAD_MB", 60),
		DownloadConcurrency: getenvInt("DOWNLOAD_CONCURRENCY", 1),
		SeparateConcurrency: getenvInt("SEPARATE_CONCURRENCY", 1),
		RenderConcurrency:   getenvInt("RENDER_CONCURRENCY", 1),
		RenderStems:         getenvInt("RENDER_STEMS", 2),
		DownloadMaxAttempts: getenvInt("DOWNLOAD_MAX_ATTEMPTS", 7),
		MaxDurationSec:      getenvInt("MAX_DURATION_SEC", 20*60),
		RenderTTLDays:       getenvInt("RENDER_TTL_DAYS", 30),
	}
	if c.PublicBaseURL != "" && !strings.Contains(c.PublicBaseURL, "://") {
		c.PublicBaseURL = "https://" + c.PublicBaseURL
	}
	if err := os.MkdirAll(c.DataDir, 0o755); err != nil {
		return c, fmt.Errorf("criar %s: %w", c.DataDir, err)
	}
	if err := c.loadSecrets(); err != nil {
		return c, err
	}
	return c, nil
}

// loadSecrets completa os segredos que não vieram do ambiente com valores gerados na primeira
// partida e guardados em DATA_DIR/secrets.json — assim as sessões e os links continuam válidos
// entre deploys sem ninguém precisar copiar segredos à mão.
func (c *Config) loadSecrets() error {
	if c.JWTSecret != "" && c.SigningSecret != "" {
		return nil
	}
	path := filepath.Join(c.DataDir, "secrets.json")
	saved := map[string]string{}
	if b, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(b, &saved)
	}
	changed := false
	fill := func(dst *string, name string) error {
		if *dst != "" {
			return nil
		}
		if saved[name] == "" {
			b := make([]byte, 32)
			if _, err := rand.Read(b); err != nil {
				return err
			}
			saved[name] = hex.EncodeToString(b)
			changed = true
		}
		*dst = saved[name]
		return nil
	}
	if err := fill(&c.JWTSecret, "jwt"); err != nil {
		return err
	}
	if err := fill(&c.SigningSecret, "signing"); err != nil {
		return err
	}
	if !changed {
		return nil
	}
	b, _ := json.Marshal(saved)
	if err := os.WriteFile(path, b, 0o600); err != nil {
		return fmt.Errorf("gravar segredos: %w", err)
	}
	return nil
}

// baseURL devolve a URL pública da API, caindo no host do pedido quando não foi configurada.
func (c Config) baseURL(reqScheme, reqHost string) string {
	if c.PublicBaseURL != "" {
		return c.PublicBaseURL
	}
	return reqScheme + "://" + reqHost
}

// internalBase é por onde os serviços de mídia e separação baixam os arquivos da API.
func (c Config) internalBase() string {
	if c.InternalBaseURL != "" {
		return c.InternalBaseURL
	}
	if c.PublicBaseURL != "" {
		return c.PublicBaseURL
	}
	return "http://127.0.0.1:" + c.Port
}

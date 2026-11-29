package main

import (
	"strconv"
	"strings"

	"github.com/syumai/workers-go/cloudflare"
)

// Config holds runtime configuration read from Worker vars and secrets.
type Config struct {
	JWTSecret        string // secret: assina tokens de sessão
	SigningSecret    string // secret: assina URLs de arquivos e webhooks
	InternalToken    string // secret: autentica chamadas entre esdras-api e esdras-ytdl
	ReplicateToken   string // secret: token da API do Replicate
	ReplicateModel   string // var: owner/name do modelo Demucs
	ReplicateVersion string // var opcional: fixa uma versão do modelo
	DemucsModel      string // var: htdemucs_6s (6 faixas)
	PublicBaseURL    string // var: URL pública do Worker (para webhooks e arquivos)
	Separator        string // var: "container" (Demucs no Cloudflare Container), "replicate" ou "mock" (só dev local)
	FirebaseAPIKey   string // var: Web API key do projeto Firebase (login com e-mail e senha)
	MaxUploadMB      int
	PBKDF2Iterations int
}

func getenv(name, def string) string {
	v := strings.TrimSpace(cloudflare.Getenv(name))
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

func loadConfig() Config {
	return Config{
		JWTSecret:        getenv("JWT_SECRET", ""),
		SigningSecret:    getenv("SIGNING_SECRET", ""),
		InternalToken:    getenv("INTERNAL_TOKEN", ""),
		ReplicateToken:   getenv("REPLICATE_API_TOKEN", ""),
		ReplicateModel:   getenv("REPLICATE_MODEL", "cjwbw/demucs"),
		ReplicateVersion: getenv("REPLICATE_VERSION", ""),
		DemucsModel:      getenv("DEMUCS_MODEL", "htdemucs_6s"),
		PublicBaseURL:    strings.TrimRight(getenv("PUBLIC_BASE_URL", ""), "/"),
		Separator:        getenv("SEPARATOR", "container"),
		FirebaseAPIKey:   getenv("FIREBASE_API_KEY", ""),
		MaxUploadMB:      getenvInt("MAX_UPLOAD_MB", 60),
		PBKDF2Iterations: getenvInt("PBKDF2_ITERATIONS", 60000),
	}
}

// baseURL returns the public URL of this Worker, falling back to the request host.
func (c Config) baseURL(reqScheme, reqHost string) string {
	if c.PublicBaseURL != "" {
		return c.PublicBaseURL
	}
	return reqScheme + "://" + reqHost
}

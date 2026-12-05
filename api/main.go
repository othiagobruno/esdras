// Esdras API — separação de faixas musicais rodando em Cloudflare Workers (Go/Wasm).
package main

import (
	"database/sql"
	"log"
	"net/http"

	"github.com/syumai/workers-go"
	"github.com/syumai/workers-go/cloudflare/cron"
	_ "github.com/syumai/workers-go/cloudflare/d1"
)

type App struct {
	store *Store
}

func main() {
	db, err := sql.Open("d1", "DB")
	if err != nil {
		log.Fatalf("abrir D1: %v", err)
	}
	app := &App{store: &Store{db: db}}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", app.wrap(app.health))
	mux.HandleFunc("GET /health", app.wrap(app.health))

	// sessão anônima por aparelho
	mux.HandleFunc("POST /v1/session", app.wrap(app.session))
	mux.HandleFunc("POST /v1/auth/login", app.wrap(app.auth(app.accountLogin)))
	mux.HandleFunc("POST /v1/auth/reset", app.wrap(app.accountReset))
	mux.HandleFunc("GET /v1/me", app.wrap(app.auth(app.me)))
	mux.HandleFunc("PATCH /v1/me", app.wrap(app.auth(app.updateMe)))
	mux.HandleFunc("DELETE /v1/me", app.wrap(app.auth(app.deleteMe)))

	// músicas
	mux.HandleFunc("GET /v1/songs", app.wrap(app.auth(app.listSongs)))
	mux.HandleFunc("POST /v1/songs", app.wrap(app.auth(app.uploadSong)))
	mux.HandleFunc("GET /v1/songs/{id}", app.wrap(app.auth(app.getSong)))
	mux.HandleFunc("PATCH /v1/songs/{id}", app.wrap(app.auth(app.updateSong)))
	mux.HandleFunc("DELETE /v1/songs/{id}", app.wrap(app.auth(app.deleteSong)))
	mux.HandleFunc("POST /v1/songs/{id}/retry", app.wrap(app.auth(app.retrySong)))
	mux.HandleFunc("POST /v1/songs/retry-failed", app.wrap(app.auth(app.retryFailedSongs)))

	// tom e mix renderizados no servidor
	mux.HandleFunc("POST /v1/songs/{id}/pitch", app.wrap(app.auth(app.requestPitch)))
	mux.HandleFunc("GET /v1/songs/{id}/pitch/{n}", app.wrap(app.auth(app.getPitch)))
	mux.HandleFunc("POST /v1/songs/{id}/mix", app.wrap(app.auth(app.requestMix)))
	mux.HandleFunc("GET /v1/songs/{id}/mix/{param}", app.wrap(app.auth(app.getMix)))
	mux.HandleFunc("POST /v1/internal/render-result", app.wrap(app.renderResult))

	// YouTube / YouTube Music
	mux.HandleFunc("POST /v1/youtube/resolve", app.wrap(app.auth(app.youtubeResolve)))
	mux.HandleFunc("POST /v1/youtube/import", app.wrap(app.auth(app.youtubeImport)))
	mux.HandleFunc("POST /v1/internal/import-result", app.wrap(app.importResult))
	mux.HandleFunc("POST /v1/internal/separation-result", app.wrap(app.separationResult))

	// arquivos (URLs assinadas) e webhooks
	mux.HandleFunc("GET /v1/files/{key...}", app.wrap(app.getFile))
	mux.HandleFunc("POST /v1/webhooks/replicate", app.wrap(app.replicateWebhook))

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, errNotFound("rota não encontrada"))
	})

	cron.ScheduleTaskNonBlock(app.cronTask)
	workers.Serve(withCORS(mux))
}

func (a *App) health(w http.ResponseWriter, r *http.Request) error {
	cfg := loadConfig()
	writeJSON(w, http.StatusOK, map[string]any{
		"name":      "esdras-api",
		"ok":        true,
		"separator": cfg.Separator,
		"model":     cfg.DemucsModel,
		"stems":     stemOrder,
	})
	return nil
}

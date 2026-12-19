// Esdras API — separação de faixas musicais. Servidor Go nativo: SQLite + arquivos em disco +
// fila de trabalhos própria. Os trabalhos pesados (yt-dlp/ffmpeg e Demucs) rodam em dois
// serviços internos, chamados pela rede privada.
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

type App struct {
	cfg   Config
	store *Store
	files *Storage
	queue *Queue
	http  *http.Client

	// pausa geral dos downloads depois de uma falha temporária (ver pauseDownloads)
	dlPause  atomic.Int64 // até quando (ms)
	dlStreak atomic.Int32 // falhas seguidas

	macs macWatch // Macs que estão separando as próprias músicas (ver macseparate.go)
}

func main() {
	log.SetFlags(0)          // a plataforma já põe data e hora nos logs
	log.SetOutput(os.Stdout) // e marcaria como erro tudo o que saísse em stderr
	cfg, err := loadConfig()
	if err != nil {
		log.Fatalf("configuração: %v", err)
	}
	limitMemory()

	store, err := openStore(filepath.Join(cfg.DataDir, "esdras.db"))
	if err != nil {
		log.Fatalf("abrir banco: %v", err)
	}
	files, err := newStorage(filepath.Join(cfg.DataDir, "files"))
	if err != nil {
		log.Fatalf("abrir armazenamento: %v", err)
	}
	app := &App{cfg: cfg, store: store, files: files, queue: newQueue(store), http: newHTTPClient()}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if n, err := store.RecoverJobs(ctx); err != nil {
		log.Fatalf("recuperar fila: %v", err)
	} else if n > 0 {
		log.Printf("fila: %d trabalho(s) interrompido(s) voltaram para a fila", n)
	}
	app.queue.Run(ctx, kindDownload, cfg.DownloadConcurrency, app.runDownload)
	app.queue.Run(ctx, kindSeparate, cfg.SeparateConcurrency, app.runSeparate)
	app.queue.Run(ctx, kindRender, cfg.RenderConcurrency, app.runRender)
	go app.janitor(ctx)

	srv := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           withCORS(app.routes()),
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       90 * time.Second,
		MaxHeaderBytes:    32 << 10,
	}
	go func() {
		<-ctx.Done()
		log.Printf("encerrando...")
		sctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := srv.Shutdown(sctx); err != nil {
			srv.Close()
		}
	}()

	log.Printf("esdras-api na porta %s · usando %d CPU (máquina: %d CPU, %s de memória) · dados em %s · separador=%s · mídia=%s",
		cfg.Port, runtime.GOMAXPROCS(0), runtime.NumCPU(), hostMemory(), cfg.DataDir, orDash(cfg.separatorTarget()), orDash(cfg.MediaURL))
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("servidor: %v", err)
	}
	app.queue.Wait(10 * time.Second)
	_ = store.Close()
}

func (a *App) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", a.wrap(a.health))
	mux.HandleFunc("GET /health", a.wrap(a.health))

	// sessão anônima por aparelho e conta opcional
	mux.HandleFunc("POST /v1/session", a.wrap(a.session))
	mux.HandleFunc("POST /v1/auth/login", a.wrap(a.auth(a.accountLogin)))
	mux.HandleFunc("POST /v1/auth/reset", a.wrap(a.accountReset))
	mux.HandleFunc("GET /v1/me", a.wrap(a.auth(a.me)))
	mux.HandleFunc("PATCH /v1/me", a.wrap(a.auth(a.updateMe)))
	mux.HandleFunc("DELETE /v1/me", a.wrap(a.auth(a.deleteMe)))

	// músicas
	mux.HandleFunc("GET /v1/songs", a.wrap(a.auth(a.listSongs)))
	mux.HandleFunc("POST /v1/songs", a.wrap(a.auth(a.uploadSong)))
	mux.HandleFunc("GET /v1/songs/{id}", a.wrap(a.auth(a.getSong)))
	mux.HandleFunc("PATCH /v1/songs/{id}", a.wrap(a.auth(a.updateSong)))
	mux.HandleFunc("DELETE /v1/songs/{id}", a.wrap(a.auth(a.deleteSong)))
	mux.HandleFunc("POST /v1/songs/{id}/retry", a.wrap(a.auth(a.retrySong)))
	mux.HandleFunc("POST /v1/songs/{id}/audio", a.wrap(a.auth(a.deliverAudio)))
	mux.HandleFunc("POST /v1/songs/{id}/audio-failed", a.wrap(a.auth(a.audioFailed)))
	mux.HandleFunc("POST /v1/songs/{id}/separation", a.wrap(a.auth(a.claimSeparation)))
	mux.HandleFunc("POST /v1/songs/{id}/separation/{lease}/renew", a.wrap(a.auth(a.renewSeparation)))
	mux.HandleFunc("POST /v1/songs/{id}/separation/{lease}/stems/{stem}", a.wrap(a.auth(a.receiveStem)))
	mux.HandleFunc("POST /v1/songs/{id}/separation/{lease}/finish", a.wrap(a.auth(a.finishSeparation)))
	mux.HandleFunc("POST /v1/songs/{id}/separation/{lease}/release", a.wrap(a.auth(a.releaseSeparation)))
	mux.HandleFunc("POST /v1/songs/retry-failed", a.wrap(a.auth(a.retryFailedSongs)))

	// tom e mix renderizados no servidor
	mux.HandleFunc("POST /v1/songs/{id}/pitch", a.wrap(a.auth(a.requestPitch)))
	mux.HandleFunc("GET /v1/songs/{id}/pitch/{n}", a.wrap(a.auth(a.getPitch)))
	mux.HandleFunc("POST /v1/songs/{id}/mix", a.wrap(a.auth(a.requestMix)))
	mux.HandleFunc("GET /v1/songs/{id}/mix/{param}", a.wrap(a.auth(a.getMix)))

	// YouTube / YouTube Music
	mux.HandleFunc("POST /v1/youtube/resolve", a.wrap(a.auth(a.youtubeResolve)))
	mux.HandleFunc("POST /v1/youtube/import", a.wrap(a.auth(a.youtubeImport)))

	// arquivos (links assinados) e painel interno
	mux.HandleFunc("GET /v1/files/{key...}", a.wrap(a.getFile))
	mux.HandleFunc("GET /v1/internal/stats", a.wrap(a.stats))

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, errNotFound("rota não encontrada"))
	})
	return mux
}

func (a *App) health(w http.ResponseWriter, r *http.Request) error {
	writeJSON(w, http.StatusOK, map[string]any{
		"name":      "esdras-api",
		"ok":        true,
		"separator": a.cfg.Separator,
		"model":     a.cfg.DemucsModel,
		"stems":     stemOrder,
	})
	return nil
}

// GET /v1/internal/stats (X-Internal-Token) — filas, músicas por estado e espaço em disco.
func (a *App) stats(w http.ResponseWriter, r *http.Request) error {
	if !a.internalAuth(r) {
		return errUnauthorized("token interno inválido")
	}
	counts, err := a.store.Counts(r.Context())
	if err != nil {
		return err
	}
	bytes, files := a.files.Usage()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	total, avail := meminfo("MemTotal:"), meminfo("MemAvailable:")
	writeJSON(w, http.StatusOK, map[string]any{
		"counts":     counts,
		"disk":       map[string]any{"bytes": bytes, "files": files},
		"memory":     map[string]any{"heapBytes": m.HeapAlloc, "sysBytes": m.Sys},
		"goroutines": runtime.NumGoroutine(),
		// a máquina inteira (todos os projetos) e os limites deste contêiner
		"host": map[string]any{"cpus": runtime.NumCPU(), "load": firstLine("/proc/loadavg"),
			"memoryBytes": total, "memoryAvailableBytes": avail},
		"limits": map[string]any{"cpu": firstLine("/sys/fs/cgroup/cpu.max"), "memory": firstLine("/sys/fs/cgroup/memory.max"),
			"memoryUsed": firstLine("/sys/fs/cgroup/memory.current")},
	})
	return nil
}

// newHTTPClient é o cliente usado para falar com os serviços internos e o Firebase. Sem prazo
// global (downloads e separações demoram): cada chamada define o seu pelo contexto.
func newHTTPClient() *http.Client {
	return &http.Client{Transport: &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		MaxIdleConns:          8,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 0,
		ForceAttemptHTTP2:     true,
	}}
}

// limitMemory ajusta o coletor de lixo ao limite de memória do contêiner (cgroup): a API fica
// bem abaixo do teto em vez de crescer até o sistema matá-la.
func limitMemory() {
	if os.Getenv("GOMEMLIMIT") != "" {
		return
	}
	limit := int64(256 << 20)
	if b, err := os.ReadFile("/sys/fs/cgroup/memory.max"); err == nil {
		if v, err := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64); err == nil && v > 0 && v/4*3 < limit {
			limit = v / 4 * 3
		}
	}
	debug.SetMemoryLimit(limit)
}

// meminfo lê um campo de /proc/meminfo (da máquina inteira), em bytes; 0 se não existir.
func meminfo(field string) int64 {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(b), "\n") {
		if f := strings.Fields(line); len(f) >= 2 && f[0] == field {
			kb, _ := strconv.ParseInt(f[1], 10, 64)
			return kb << 10
		}
	}
	return 0
}

// hostMemory é a memória total da máquina, para o log de partida (ajuda a dimensionar os limites).
func hostMemory() string {
	if b := meminfo("MemTotal:"); b > 0 {
		return fmt.Sprintf("%.1f GB", float64(b)/(1<<30))
	}
	return "?"
}

func firstLine(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	line, _, _ := strings.Cut(string(b), "\n")
	return strings.TrimSpace(line)
}

func orDash(s string) string {
	if s == "" {
		return "—"
	}
	return s
}

func (c Config) separatorTarget() string {
	if c.Separator == "mock" {
		return "mock"
	}
	return c.SeparatorURL
}

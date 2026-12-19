package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// ---------- serviços de mentira ----------

type fakeSeparator struct {
	t        *testing.T
	mu       sync.Mutex
	jobs     map[string]int // id -> consultas feitas
	started  atomic.Int32
	deleted  atomic.Int32
	inputLen atomic.Int64
	hold     atomic.Bool // enquanto ligado, nenhuma separação termina
}

func (f *fakeSeparator) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /jobs", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Internal-Token") != "tok" {
			w.WriteHeader(401)
			return
		}
		var in struct{ ID, URL string }
		_ = json.NewDecoder(r.Body).Decode(&in)
		f.mu.Lock()
		_, known := f.jobs[in.ID]
		if !known {
			f.jobs[in.ID] = 0
		}
		f.mu.Unlock()
		if !known {
			f.started.Add(1)
			res, err := http.Get(in.URL) // o separador baixa o original pela API
			if err != nil || res.StatusCode != 200 {
				f.t.Errorf("separador não conseguiu baixar o original: %v %v", err, res)
				w.WriteHeader(500)
				return
			}
			n, _ := io.Copy(io.Discard, res.Body)
			res.Body.Close()
			f.inputLen.Store(n)
		}
		json.NewEncoder(w).Encode(map[string]any{"state": "queued", "progress": 0})
	})
	mux.HandleFunc("GET /jobs/{id}", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		n, ok := f.jobs[r.PathValue("id")]
		if ok {
			f.jobs[r.PathValue("id")] = n + 1
		}
		f.mu.Unlock()
		switch {
		case !ok:
			w.WriteHeader(404)
		case n < 2 || f.hold.Load():
			json.NewEncoder(w).Encode(map[string]any{"state": "running", "progress": 40 * min(n+1, 2)})
		default:
			json.NewEncoder(w).Encode(map[string]any{"state": "done", "progress": 100, "stems": stemOrder,
				"bpm": 120.4, "key": "F#m", "durationSec": 3.2})
		}
	})
	mux.HandleFunc("GET /jobs/{id}/{stem}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/mpeg")
		io.WriteString(w, strings.Repeat(r.PathValue("stem")+"|", 400))
	})
	mux.HandleFunc("DELETE /jobs/{id}", func(w http.ResponseWriter, r *http.Request) {
		f.deleted.Add(1)
		f.mu.Lock()
		delete(f.jobs, r.PathValue("id"))
		f.mu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
	return mux
}

type fakeMedia struct {
	t         *testing.T
	downloads atomic.Int32
	failFirst atomic.Int32 // quantos downloads falham antes de dar certo
	processes atomic.Int32
}

func (f *fakeMedia) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /resolve", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"kind": "video", "id": "abcdefghijk", "title": "Teste",
			"entries": []map[string]any{{"id": "abcdefghijk", "title": "Teste", "artist": "Banda", "durationSec": 3}}})
	})
	mux.HandleFunc("POST /download", func(w http.ResponseWriter, r *http.Request) {
		var in struct{ ID string }
		_ = json.NewDecoder(r.Body).Decode(&in)
		f.downloads.Add(1)
		if f.failFirst.Add(-1) >= 0 {
			w.WriteHeader(503)
			json.NewEncoder(w).Encode(map[string]any{"error": "limite", "reason": "rate_limited", "retryable": true})
			return
		}
		if in.ID == "PRIVATEvid0" {
			w.WriteHeader(422)
			json.NewEncoder(w).Encode(map[string]any{"error": "Este vídeo ou playlist é privado.", "reason": "private", "retryable": false})
			return
		}
		meta, _ := json.Marshal(map[string]any{"id": in.ID, "durationSec": 187})
		w.Header().Set("Content-Type", "audio/mp4")
		w.Header().Set("X-Ext", "m4a")
		w.Header().Set("X-Meta", base64.StdEncoding.EncodeToString(meta))
		io.WriteString(w, strings.Repeat("audio:"+in.ID+";", 2000))
	})
	mux.HandleFunc("POST /process", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Op     string
			URL    string
			Inputs []struct{ URL string }
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		urls := []string{in.URL}
		if in.Op == "mix" {
			urls = urls[:0]
			for _, i := range in.Inputs {
				urls = append(urls, i.URL)
			}
		}
		for _, u := range urls {
			res, err := http.Get(u) // o ffmpeg baixa as faixas pela API
			if err != nil || res.StatusCode != 200 {
				f.t.Errorf("mídia não conseguiu baixar a faixa: %v %v", err, res)
				w.WriteHeader(500)
				return
			}
			res.Body.Close()
		}
		f.processes.Add(1)
		w.Header().Set("Content-Type", "audio/mpeg")
		io.WriteString(w, strings.Repeat(in.Op+"|", 600))
	})
	return mux
}

// ---------- ambiente de teste ----------

type env struct {
	t     *testing.T
	app   *App
	url   string
	sep   *fakeSeparator
	media *fakeMedia
}

func newEnv(t *testing.T) *env {
	t.Helper()
	sepPoll, leaderWait = 15*time.Millisecond, 30*time.Millisecond
	pauseYouTube, pauseOther = 20*time.Millisecond, 20*time.Millisecond
	downloadBackoff = []time.Duration{30 * time.Millisecond}

	e := &env{t: t, sep: &fakeSeparator{t: t, jobs: map[string]int{}}, media: &fakeMedia{t: t}}
	sepSrv := httptest.NewServer(e.sep.handler())
	mediaSrv := httptest.NewServer(e.media.handler())
	dir := t.TempDir()
	cfg := Config{Port: "0", DataDir: dir, JWTSecret: "jwt-secret", SigningSecret: "sign-secret", InternalToken: "tok",
		MediaURL: mediaSrv.URL, SeparatorURL: sepSrv.URL, Separator: "demucs", DemucsModel: "htdemucs_6s",
		MaxUploadMB: 1, DownloadConcurrency: 1, SeparateConcurrency: 1, RenderConcurrency: 1, RenderStems: 2,
		DownloadMaxAttempts: 4, MaxDurationSec: 1200, RenderTTLDays: 30}
	store, err := openStore(filepath.Join(dir, "esdras.db"))
	if err != nil {
		t.Fatal(err)
	}
	files, err := newStorage(filepath.Join(dir, "files"))
	if err != nil {
		t.Fatal(err)
	}
	e.app = &App{cfg: cfg, store: store, files: files, queue: newQueue(store), http: newHTTPClient()}
	api := httptest.NewServer(withCORS(e.app.routes()))
	e.url = api.URL
	e.app.cfg.InternalBaseURL = api.URL
	ctx, cancel := context.WithCancel(context.Background())
	e.app.queue.Run(ctx, kindDownload, 1, e.app.runDownload)
	e.app.queue.Run(ctx, kindSeparate, 1, e.app.runSeparate)
	e.app.queue.Run(ctx, kindRender, 1, e.app.runRender)
	t.Cleanup(func() {
		cancel()
		e.app.queue.Wait(5 * time.Second)
		api.Close()
		sepSrv.Close()
		mediaSrv.Close()
		store.Close()
	})
	return e
}

// call faz um pedido JSON e devolve o status e o corpo decodificado.
func (e *env) call(method, path, token string, body any, hdr ...string) (int, map[string]any) {
	e.t.Helper()
	var rd io.Reader
	switch b := body.(type) {
	case nil:
	case []byte:
		rd = bytes.NewReader(b)
	default:
		j, _ := json.Marshal(b)
		rd = bytes.NewReader(j)
	}
	req, _ := http.NewRequest(method, e.url+path, rd)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	out := map[string]any{}
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

func (e *env) login(device string) string {
	e.t.Helper()
	st, out := e.call("POST", "/v1/session", "", map[string]string{"deviceId": strings.Repeat(device, 40)})
	if st != 200 && st != 201 {
		e.t.Fatalf("sessão: %d %v", st, out)
	}
	return out["token"].(string)
}

// waitSong espera a música chegar a um estado final e devolve o JSON dela.
func (e *env) waitSong(token, id, want string) map[string]any {
	e.t.Helper()
	var song map[string]any
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		st, out := e.call("GET", "/v1/songs/"+id, token, nil)
		if st != 200 {
			e.t.Fatalf("GET song: %d %v", st, out)
		}
		song = out["song"].(map[string]any)
		if s := song["status"]; s == want {
			return song
		} else if s == StatusFailed || s == StatusSucceeded {
			e.t.Fatalf("música terminou em %v (%v), esperava %s", s, song["error"], want)
		}
	}
	e.t.Fatalf("tempo esgotado esperando %s: %v", want, song)
	return nil
}

func (e *env) upload(token string, data []byte, name string) map[string]any {
	e.t.Helper()
	st, out := e.call("POST", "/v1/songs", token, data, "X-Filename", name, "X-Title", "Can%C3%A7%C3%A3o", "Content-Type", "audio/mpeg")
	if st != 201 {
		e.t.Fatalf("upload: %d %v", st, out)
	}
	return out["song"].(map[string]any)
}

func audio(seed string) []byte { return []byte(strings.Repeat(seed, 3000)) }

// ---------- testes ----------

func TestUploadSeparateAndServe(t *testing.T) {
	e := newEnv(t)
	tok := e.login("a")
	data := audio("la")
	song := e.upload(tok, data, "minha música.mp3")
	if song["title"] != "Canção" || song["status"] != StatusProcessing {
		t.Fatalf("música recém-enviada: %v", song)
	}
	id := song["id"].(string)
	song = e.waitSong(tok, id, StatusSucceeded)
	stems := song["stems"].([]any)
	if len(stems) != len(stemOrder) {
		t.Fatalf("faixas: %v", stems)
	}
	if song["bpm"].(float64) != 120 || song["key"] != "F#m" || song["durationSec"].(float64) != 3 {
		t.Errorf("análise não preenchida: bpm=%v key=%v dur=%v", song["bpm"], song["key"], song["durationSec"])
	}
	if got := e.sep.inputLen.Load(); got != int64(len(data)) {
		t.Errorf("separador recebeu %d bytes, esperava %d", got, len(data))
	}

	// arquivo com Range (o player pula para o meio do áudio) e cache por ETag
	u := stems[0].(map[string]any)["url"].(string)
	req, _ := http.NewRequest("GET", u, nil)
	req.Header.Set("Range", "bytes=7-13")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	part, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 206 || string(part) != "vocals|"[0:7] || res.Header.Get("Content-Type") != "audio/mpeg" {
		t.Errorf("Range: %d %q %s", res.StatusCode, part, res.Header.Get("Content-Type"))
	}
	req, _ = http.NewRequest("GET", u, nil)
	req.Header.Set("If-None-Match", res.Header.Get("ETag"))
	if res, _ = http.DefaultClient.Do(req); res.StatusCode != 304 {
		t.Errorf("If-None-Match: %d", res.StatusCode)
	}
	if res, _ = http.Get(strings.Replace(u, "sig=", "sig=0", 1)); res.StatusCode != 401 {
		t.Errorf("assinatura adulterada: %d", res.StatusCode)
	}
	// o link é o mesmo em pedidos seguidos (o cache do app e do navegador funciona)
	_, again := e.call("GET", "/v1/songs/"+id, tok, nil)
	if again["song"].(map[string]any)["stems"].([]any)[0].(map[string]any)["url"] != u {
		t.Errorf("o link assinado mudou entre dois pedidos")
	}

	// mesmo áudio enviado por outra pessoa: faixas na hora, sem separar de novo
	tokB := e.login("b")
	dup := e.upload(tokB, data, "copia.mp3")
	if dup["status"] != StatusSucceeded || len(dup["stems"].([]any)) != len(stemOrder) {
		t.Fatalf("cópia deveria reaproveitar as faixas: %v", dup)
	}
	if n := e.sep.started.Load(); n != 1 {
		t.Errorf("separações feitas: %d, esperava 1", n)
	}

	// apagar a original não afeta a cópia
	if st, _ := e.call("DELETE", "/v1/songs/"+id, tok, nil); st != 200 {
		t.Fatalf("apagar: %d", st)
	}
	if e.app.files.Exists(stemKey(id, "vocals")) {
		t.Errorf("faixas da música apagada continuam no disco")
	}
	dupURL := dup["stems"].([]any)[0].(map[string]any)["url"].(string)
	if res, _ = http.Get(dupURL); res.StatusCode != 200 {
		t.Errorf("faixa da cópia sumiu: %d", res.StatusCode)
	}
	if st, _ := e.call("GET", "/v1/songs/"+id, tokB, nil); st != 404 {
		t.Errorf("música de outro usuário: %d", st)
	}
}

func TestUploadRejections(t *testing.T) {
	e := newEnv(t)
	tok := e.login("a")
	if st, _ := e.call("POST", "/v1/songs", tok, audio("x"), "X-Filename", "virus.exe"); st != 400 {
		t.Errorf("extensão proibida: %d", st)
	}
	if st, _ := e.call("POST", "/v1/songs", tok, make([]byte, 2<<20), "X-Filename", "grande.mp3"); st != 400 {
		t.Errorf("arquivo acima do limite: %d", st)
	}
	if st, _ := e.call("POST", "/v1/songs", tok, []byte("oi"), "X-Filename", "vazio.mp3"); st != 400 {
		t.Errorf("arquivo vazio: %d", st)
	}
	if st, _ := e.call("POST", "/v1/songs", "", audio("x"), "X-Filename", "a.mp3"); st != 401 {
		t.Errorf("sem sessão: %d", st)
	}
	if _, n := e.app.files.Usage(); n != 0 {
		t.Errorf("uploads recusados deixaram %d arquivo(s) no disco", n)
	}
}

func TestYouTubeImportRetryAndReuse(t *testing.T) {
	e := newEnv(t)
	tok := e.login("a")
	e.media.failFirst.Store(2) // o YouTube "pede uma pausa" duas vezes
	st, out := e.call("POST", "/v1/youtube/import", tok, map[string]any{"items": []map[string]any{
		{"id": "abcdefghijk", "title": "Teste", "artist": "Banda", "durationSec": 0},
		{"id": "inválido", "title": "x"},
		{"id": "LONGvideo00", "title": "longa", "durationSec": 5000},
	}})
	if st != 201 || out["skipped"].(float64) != 2 {
		t.Fatalf("import: %d %v", st, out)
	}
	song := out["songs"].([]any)[0].(map[string]any)
	id := song["id"].(string)
	song = e.waitSong(tok, id, StatusSucceeded)
	if n := e.media.downloads.Load(); n != 3 {
		t.Errorf("downloads tentados: %d, esperava 3", n)
	}
	if song["durationSec"].(float64) != 187 || !strings.HasSuffix(song["originalName"].(string), ".m4a") || song["originalUrl"] == "" {
		t.Errorf("metadados do download: %v", song)
	}

	// repetir o import não duplica
	_, out = e.call("POST", "/v1/youtube/import", tok, map[string]any{"items": []map[string]any{{"id": "abcdefghijk"}}})
	if len(out["songs"].([]any)) != 0 || out["skipped"].(float64) != 1 {
		t.Errorf("import repetido: %v", out)
	}

	// outra pessoa importa o mesmo vídeo: pronto na hora, sem baixar nem separar
	tokB := e.login("b")
	_, out = e.call("POST", "/v1/youtube/import", tokB, map[string]any{"items": []map[string]any{{"id": "abcdefghijk", "title": "Teste"}}})
	other := out["songs"].([]any)[0].(map[string]any)
	if other["status"] != StatusSucceeded || len(other["stems"].([]any)) != len(stemOrder) {
		t.Fatalf("o segundo import deveria reaproveitar tudo: %v", other)
	}
	if e.media.downloads.Load() != 3 || e.sep.started.Load() != 1 {
		t.Errorf("trabalho repetido: %d downloads, %d separações", e.media.downloads.Load(), e.sep.started.Load())
	}

	// erro definitivo: falha logo, com a mensagem do serviço, sem insistir
	_, out = e.call("POST", "/v1/youtube/import", tok, map[string]any{"items": []map[string]any{{"id": "PRIVATEvid0", "title": "privado"}}})
	priv := e.waitSong(tok, out["songs"].([]any)[0].(map[string]any)["id"].(string), StatusFailed)
	if !strings.Contains(priv["error"].(string), "privado") || e.media.downloads.Load() != 4 {
		t.Errorf("vídeo privado: %v (%d downloads)", priv["error"], e.media.downloads.Load())
	}
	// tentar de novo todas as que falharam
	if _, out = e.call("POST", "/v1/songs/retry-failed", tok, nil); out["retried"].(float64) != 1 {
		t.Errorf("retry-failed: %v", out)
	}
	e.waitSong(tok, priv["id"].(string), StatusFailed)
}

func TestSameVideoImportedTogetherIsSeparatedOnce(t *testing.T) {
	e := newEnv(t)
	tokA, tokB := e.login("a"), e.login("b")
	item := map[string]any{"items": []map[string]any{{"id": "abcdefghijk", "title": "Teste"}}}
	_, outA := e.call("POST", "/v1/youtube/import", tokA, item)
	_, outB := e.call("POST", "/v1/youtube/import", tokB, item)
	idA := outA["songs"].([]any)[0].(map[string]any)["id"].(string)
	idB := outB["songs"].([]any)[0].(map[string]any)["id"].(string)
	e.waitSong(tokA, idA, StatusSucceeded)
	e.waitSong(tokB, idB, StatusSucceeded)
	if e.media.downloads.Load() != 1 || e.sep.started.Load() != 1 {
		t.Errorf("mesmo vídeo ao mesmo tempo: %d downloads e %d separações, esperava 1 e 1",
			e.media.downloads.Load(), e.sep.started.Load())
	}
}

func TestPitchAndMix(t *testing.T) {
	e := newEnv(t)
	tok := e.login("a")
	id := e.upload(tok, audio("do"), "a.mp3")["id"].(string)
	e.waitSong(tok, id, StatusSucceeded)

	wait := func(path string) map[string]any {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
			st, out := e.call("GET", path, tok, nil)
			if st != 200 {
				t.Fatalf("GET %s: %d %v", path, st, out)
			}
			if rd := out["render"].(map[string]any); rd["status"] != "processing" {
				return rd
			}
		}
		t.Fatalf("tempo esgotado em %s", path)
		return nil
	}

	st, out := e.call("POST", "/v1/songs/"+id+"/pitch", tok, map[string]any{"semitones": -3})
	if st != 200 || out["render"].(map[string]any)["status"] != "processing" {
		t.Fatalf("pitch: %d %v", st, out)
	}
	rd := wait("/v1/songs/" + id + "/pitch/-3")
	if rd["status"] != "succeeded" || len(rd["stems"].([]any)) != len(stemOrder) || rd["semitones"].(float64) != -3 {
		t.Fatalf("pitch pronto: %v", rd)
	}
	if res, _ := http.Get(rd["stems"].([]any)[0].(map[string]any)["url"].(string)); res.StatusCode != 200 {
		t.Errorf("faixa em outro tom: %d", res.StatusCode)
	}
	// pedir o mesmo tom de novo reaproveita o que já está pronto
	_, out = e.call("POST", "/v1/songs/"+id+"/pitch", tok, map[string]any{"semitones": -3})
	if out["render"].(map[string]any)["status"] != "succeeded" || e.media.processes.Load() != int32(len(stemOrder)) {
		t.Errorf("pitch repetido refez o trabalho: %v (%d processamentos)", out, e.media.processes.Load())
	}
	if st, _ = e.call("POST", "/v1/songs/"+id+"/pitch", tok, map[string]any{"semitones": 13}); st != 400 {
		t.Errorf("tom fora do limite: %d", st)
	}

	st, out = e.call("POST", "/v1/songs/"+id+"/mix", tok, map[string]any{"semitones": 2, "tempo": 0.9,
		"volumes": map[string]float64{"vocals": 0, "drums": 1.2}})
	if st != 200 {
		t.Fatalf("mix: %d %v", st, out)
	}
	param := out["render"].(map[string]any)["param"].(string)
	rd = wait("/v1/songs/" + id + "/mix/" + param)
	if rd["status"] != "succeeded" || rd["url"] == nil {
		t.Fatalf("mix pronto: %v", rd)
	}
	if res, _ := http.Get(rd["url"].(string)); res.StatusCode != 200 {
		t.Errorf("mix: %d", res.StatusCode)
	}
	if st, _ = e.call("POST", "/v1/songs/"+id+"/mix", tok, map[string]any{"volumes": map[string]float64{
		"vocals": 0, "guitar": 0, "drums": 0, "bass": 0, "piano": 0, "other": 0}}); st != 400 {
		t.Errorf("mix sem nenhuma faixa: %d", st)
	}

	// apagar a música leva junto tons e mixes
	e.call("DELETE", "/v1/songs/"+id, tok, nil)
	if _, n := e.app.files.Usage(); n != 0 {
		t.Errorf("sobraram %d arquivo(s) depois de apagar a música", n)
	}
	if c, _ := e.app.store.Counts(context.Background()); c["renders"] != 0 {
		t.Errorf("sobraram renderizações no banco: %v", c)
	}
}

func TestQueueTakesTurnsBetweenUsers(t *testing.T) {
	store, err := openStore(filepath.Join(t.TempDir(), "q.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	ctx := context.Background()
	for i := 1; i <= 4; i++ { // ana manda uma playlist...
		store.EnqueueJob(ctx, kindDownload, fmt.Sprintf("ana%d", i), "ana", "{}", 0)
	}
	store.EnqueueJob(ctx, kindDownload, "bia1", "bia", "{}", 0) // ...e bia, uma música só
	store.EnqueueJob(ctx, kindDownload, "bia2", "bia", "{}", time.Hour)

	pos, _ := store.QueuePositions(ctx, kindDownload)
	if pos["ana1"] != 0 || pos["bia1"] != 1 || pos["ana2"] != 2 {
		t.Errorf("posições na fila: %v", pos)
	}
	got := []string{}
	for {
		j, err := store.ClaimJob(ctx, kindDownload)
		if err != nil {
			t.Fatal(err)
		}
		if j == nil {
			break
		}
		got = append(got, j.Ref)
		store.FinishJob(ctx, j.ID)
	}
	if want := "ana1 bia1 ana2 ana3 ana4"; strings.Join(got, " ") != want {
		t.Errorf("ordem da fila: %v, esperava %s", got, want)
	}
	// quem só esperou (sem gastar tentativa) não perde a vez
	store.EnqueueJob(ctx, kindRender, "ana:r", "ana", "{}", 0)
	store.EnqueueJob(ctx, kindRender, "bia:r", "bia", "{}", 0)
	w, _ := store.ClaimJob(ctx, kindRender)
	store.RequeueJob(ctx, w.ID, w.Attempts, 0)
	store.GiveTurnBack(ctx, w)
	if again, _ := store.ClaimJob(ctx, kindRender); again == nil || again.Ref != w.Ref {
		t.Errorf("depois de esperar, a vez deveria continuar com %s: %+v", w.Ref, again)
	}
	// repor um trabalho que está rodando não deixa o fim da execução antiga apagá-lo
	store.EnqueueJob(ctx, kindSeparate, "s1", "ana", "{}", 0)
	j, _ := store.ClaimJob(ctx, kindSeparate)
	store.EnqueueJob(ctx, kindSeparate, "s1", "ana", "{}", 0)
	store.FinishJob(ctx, j.ID)
	if ok, _ := store.JobExists(ctx, j.ID); !ok {
		t.Errorf("o novo pedido foi apagado pelo fim da execução antiga")
	}
	// o que estava rodando quando o servidor parou volta para a fila na partida seguinte
	if n, _ := store.RecoverJobs(ctx); n != 1 {
		t.Errorf("trabalhos recuperados: %d, esperava 1 (o render que ficou rodando)", n)
	}
}

func TestJanitorRescuesSongsWithoutJob(t *testing.T) {
	e := newEnv(t)
	tok := e.login("a")
	ctx := context.Background()
	// música "processando" sem trabalho na fila, como depois de uma queda entre os dois passos
	u, _ := e.app.store.UserByDevice(ctx, deviceHandle(strings.Repeat("a", 40)))
	if _, _, err := e.app.files.Put("originals/lost.mp3", bytes.NewReader(audio("re")), 0); err != nil {
		t.Fatal(err)
	}
	old := nowMs() - 10*60*1000
	lost := &Song{ID: "lost", UserID: u.ID, Title: "Perdida", Status: StatusProcessing, Source: "upload",
		OriginalKey: "originals/lost.mp3", Stems: []string{}, CreatedAt: old, UpdatedAt: old}
	if err := e.app.store.CreateSong(ctx, lost); err != nil {
		t.Fatal(err)
	}
	e.app.rescueSongs(ctx)
	e.waitSong(tok, "lost", StatusSucceeded)
}

func TestStorageRejectsBadKeys(t *testing.T) {
	root := t.TempDir()
	s, err := newStorage(filepath.Join(root, "files"))
	if err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(root, "segredo.txt"), []byte("x"), 0o600)
	for _, key := range []string{"../segredo.txt", "originals/../../segredo.txt", "stems/a/../../../segredo.txt",
		"/etc/passwd", "outros/a.mp3", "originals/", "originals/a b.mp3", ".tmp/x", "stems/a/b/c/d.mp3"} {
		if _, _, err := s.Open(key); err == nil {
			t.Errorf("chave %q deveria ser recusada", key)
		}
		if _, _, err := s.Put(key, strings.NewReader("x"), 0); err == nil {
			t.Errorf("gravação em %q deveria ser recusada", key)
		}
	}
	if _, _, err := s.Put("stems/abc/p-3/vocals.mp3", strings.NewReader("ok"), 0); err != nil {
		t.Errorf("chave válida recusada: %v", err)
	}
	if _, _, err := s.Put("originals/big.mp3", strings.NewReader("12345"), 4); err != errTooLarge {
		t.Errorf("limite de tamanho: %v", err)
	}
	if s.Exists("originals/big.mp3") {
		t.Errorf("arquivo acima do limite ficou no disco")
	}
}

// Quem espera quem quando o mesmo áudio entra duas vezes: vale quem está mais adiantado, não quem
// foi criado antes (a fila alterna entre usuários, então a ordem de criação não é a de execução).
func TestSameAudioAhead(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	st := e.app.store
	mk := func(id, status string, created int64) *Song {
		if err := st.CreateUser(ctx, &User{ID: "u-" + id, Name: id, Email: id + "@teste", CreatedAt: created}); err != nil {
			t.Fatal(err)
		}
		s := &Song{ID: id, UserID: "u-" + id, Title: id, Status: status, Source: "youtube", SourceID: "abcdefghijk",
			ContentHash: "hash", Stems: []string{}, CreatedAt: created, UpdatedAt: created}
		if err := st.CreateSong(ctx, s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	run := func(kind, id string) {
		t.Helper()
		if _, err := st.db.ExecContext(ctx, `INSERT INTO jobs (id, kind, ref, owner, payload, state, attempts, run_at, created_at, updated_at)
			VALUES (?, ?, ?, 'u', '', 'running', 0, 0, 0, 0)`, kind+":"+id, kind, id); err != nil {
			t.Fatal(err)
		}
	}
	ahead := func(s *Song, kind string) bool {
		t.Helper()
		ok, err := st.SameAudioAhead(ctx, s, kind)
		if err != nil {
			t.Fatal(err)
		}
		return ok
	}

	old := mk("old", StatusDownloading, 1000)
	young := mk("young", StatusDownloading, 2000)
	if ahead(old, kindDownload) || ahead(young, kindDownload) {
		t.Fatal("ninguém começou: nenhuma das duas deveria esperar")
	}
	// as duas baixando ao mesmo tempo: só a mais antiga segue
	run(kindDownload, "old")
	run(kindDownload, "young")
	if ahead(old, kindDownload) || !ahead(young, kindDownload) {
		t.Fatal("downloads simultâneos: a mais nova espera, a mais antiga segue")
	}
	// a mais nova já baixou e está separando: a mais antiga (que ainda ia baixar) é quem espera
	if _, err := st.db.ExecContext(ctx, `DELETE FROM jobs`); err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.ExecContext(ctx, `UPDATE songs SET status = ? WHERE id = 'young'`, StatusProcessing); err != nil {
		t.Fatal(err)
	}
	if !ahead(old, kindDownload) {
		t.Fatal("a outra já está na separação: quem ainda ia baixar deveria esperar")
	}
	// na separação, uma que só está na fila não segura a outra; rodando (e mais antiga), segura
	young.Status = StatusProcessing
	if _, err := st.db.ExecContext(ctx, `UPDATE songs SET status = ? WHERE id = 'old'`, StatusProcessing); err != nil {
		t.Fatal(err)
	}
	if ahead(young, kindSeparate) || ahead(old, kindSeparate) {
		t.Fatal("nenhuma separação rodando: ninguém espera")
	}
	run(kindSeparate, "old")
	if !ahead(young, kindSeparate) || ahead(old, kindSeparate) {
		t.Fatal("separação da mais antiga rodando: a mais nova espera")
	}
	// áudio diferente nunca espera
	other := &Song{ID: "other", UserID: "u-old", Title: "x", Status: StatusDownloading, Source: "youtube", SourceID: "zzzzzzzzzzz", Stems: []string{}, CreatedAt: 3000, UpdatedAt: 3000}
	if err := st.CreateSong(ctx, other); err != nil {
		t.Fatal(err)
	}
	if ahead(other, kindDownload) {
		t.Fatal("vídeo diferente não deveria esperar")
	}
}

func TestPlaylistsAndAudioFromMac(t *testing.T) {
	e := newEnv(t)
	tok := e.login("a")
	e.media.failFirst.Store(1 << 20) // o YouTube recusa o servidor sempre
	downloadBackoff = []time.Duration{time.Hour}
	items := []map[string]any{{"id": "aaaaaaaaaaa", "title": "Um"}, {"id": "bbbbbbbbbbb", "title": "Dois"}}
	_, out := e.call("POST", "/v1/youtube/import", tok, map[string]any{"items": items, "playlist": map[string]any{"id": "PL1", "title": "Louvor"}})
	id := out["songs"].([]any)[0].(map[string]any)["id"].(string)

	// a mesma música em outra playlist, em outro lugar: não duplica
	st, out := e.call("POST", "/v1/youtube/import", tok, map[string]any{"items": []map[string]any{items[1], items[0]}, "playlist": map[string]any{"id": "PL2", "title": "Ensaio"}})
	if st != 201 || len(out["songs"].([]any)) != 0 {
		t.Fatalf("segunda playlist: %d %v", st, out)
	}
	lists := func(token string) map[string][]any {
		res := map[string][]any{}
		_, out := e.call("GET", "/v1/songs", token, nil)
		for _, s := range out["songs"].([]any) {
			m := s.(map[string]any)
			ls, _ := m["playlists"].([]any)
			res[m["title"].(string)] = ls
		}
		return res
	}
	if l := lists(tok); len(l) != 2 || len(l["Um"]) != 2 || l["Um"][0].(map[string]any)["title"] != "Louvor" ||
		l["Um"][0].(map[string]any)["pos"].(float64) != 0 || l["Um"][1].(map[string]any)["pos"].(float64) != 1 {
		t.Fatalf("playlists: %v", l)
	}

	// o app do Mac entrega o áudio
	tokB := e.login("b")
	if st, _ = e.call("POST", "/v1/songs/"+id+"/audio", tokB, audio("x"), "X-Filename", "a.m4a"); st != 404 {
		t.Errorf("música de outra pessoa: %d", st)
	}
	if st, _ = e.call("POST", "/v1/songs/"+id+"/audio", tok, []byte("curto"), "X-Filename", "a.m4a"); st != 400 {
		t.Errorf("áudio incompleto: %d", st)
	}
	data := bytes.Repeat([]byte("mac"), 10000)
	if st, out = e.call("POST", "/v1/songs/"+id+"/audio", tok, data, "X-Filename", "a.m4a"); st != 200 {
		t.Fatalf("entregar áudio: %d %v", st, out)
	}
	e.waitSong(tok, id, StatusSucceeded)
	if st, _ = e.call("POST", "/v1/songs/"+id+"/audio", tok, data, "X-Filename", "a.m4a"); st != 409 {
		t.Errorf("segunda entrega: %d", st)
	}

	// áudio vindo de um app não é repassado a outra pessoa que importe o mesmo vídeo
	_, out = e.call("POST", "/v1/youtube/import", tokB, map[string]any{"items": items[:1], "playlist": map[string]any{"id": "PL1", "title": "Louvor"}})
	if s := out["songs"].([]any)[0].(map[string]any); s["status"] != StatusDownloading {
		t.Errorf("reaproveitou áudio não confiável: %v", s)
	}

	// aparelho -> conta: a playlist repetida é juntada
	ctx := context.Background()
	a, _ := e.app.store.UserByDevice(ctx, deviceHandle(strings.Repeat("a", 40)))
	b, _ := e.app.store.UserByDevice(ctx, deviceHandle(strings.Repeat("b", 40)))
	if err := e.app.store.MoveSongs(ctx, b.ID, a.ID); err != nil {
		t.Fatal(err)
	}
	if err := e.app.store.DeleteUser(ctx, b.ID); err != nil {
		t.Fatal(err)
	}
	refs, _ := e.app.store.PlaylistsOf(ctx, a.ID)
	names := map[string]int{}
	for _, rs := range refs {
		for _, p := range rs {
			names[p.ID]++
		}
	}
	if len(refs) != 3 || len(names) != 2 {
		t.Errorf("playlists depois de juntar: %v", refs)
	}

	// o Mac também não conseguiu: mostra o motivo; importar de novo tenta a mesma música
	_, out = e.call("GET", "/v1/songs", tok, nil)
	for _, s := range out["songs"].([]any) {
		if m := s.(map[string]any); m["title"] == "Dois" {
			id = m["id"].(string)
		}
	}
	e.call("POST", "/v1/songs/"+id+"/audio-failed", tok, map[string]any{"message": "Vídeo removido."})
	if s := e.waitSong(tok, id, StatusFailed); s["error"] != "Vídeo removido." {
		t.Errorf("motivo: %v", s["error"])
	}
	_, out = e.call("POST", "/v1/youtube/import", tok, map[string]any{"items": items[1:]})
	if ss := out["songs"].([]any); len(ss) != 1 || ss[0].(map[string]any)["id"] != id || ss[0].(map[string]any)["status"] != StatusDownloading {
		t.Errorf("importar uma que falhou: %v", out)
	}
}

package main

import (
	"bytes"
	"context"
	"testing"
	"time"
)

func mp3(seed string) []byte { return append([]byte{0xFF, 0xFB}, bytes.Repeat([]byte(seed), 2000)...) }

// claim espera o servidor criar o trabalho e pega a música para o Mac.
func (e *env) claim(tok, id string) string {
	e.t.Helper()
	st, out := e.call("POST", "/v1/songs/"+id+"/separation", tok, nil)
	if st != 200 || out["lease"] == "" {
		e.t.Fatalf("pegar a música: %d %v", st, out)
	}
	return "/v1/songs/" + id + "/separation/" + out["lease"].(string)
}

func TestMacTakesOverSeparation(t *testing.T) {
	e := newEnv(t)
	e.sep.hold.Store(true)
	tok, tokB := e.login("a"), e.login("b")
	id := e.upload(tok, audio("um"), "a.mp3")["id"].(string)
	if st, _ := e.call("POST", "/v1/songs/"+id+"/separation", tokB, nil); st != 404 {
		t.Errorf("música de outra pessoa: %d", st)
	}
	base := e.claim(tok, id)
	if st, _ := e.call("POST", "/v1/songs/"+id+"/separation", tok, nil); st != 409 {
		t.Errorf("segundo Mac: %d", st)
	}
	if st, _ := e.call("POST", base+"/renew", tok, map[string]any{"progress": 40}); st != 200 {
		t.Errorf("renovar: %d", st)
	}
	if _, out := e.call("GET", "/v1/songs/"+id, tok, nil); out["song"].(map[string]any)["progress"].(float64) != 40 {
		t.Errorf("progresso: %v", out)
	}
	if st, _ := e.call("POST", base+"/stems/vocals", tok, bytes.Repeat([]byte("<html>"), 900)); st != 400 {
		t.Errorf("faixa que não é MP3: %d", st)
	}
	if st, _ := e.call("POST", base+"/stems/flauta", tok, mp3("x")); st != 400 {
		t.Errorf("faixa desconhecida: %d", st)
	}
	for _, name := range stemOrder[1:] {
		if st, out := e.call("POST", base+"/stems/"+name, tok, mp3(name)); st != 200 {
			t.Fatalf("enviar %s: %d %v", name, st, out)
		}
	}
	res := map[string]any{"bpm": 133.6, "key": "G", "durationSec": 200.4}
	if st, _ := e.call("POST", base+"/finish", tok, res); st != 400 {
		t.Errorf("concluir sem todas as faixas: %d", st)
	}
	e.call("POST", base+"/stems/"+stemOrder[0], tok, mp3("y"))
	if st, _ := e.call("POST", "/v1/songs/"+id+"/separation/outra/finish", tok, res); st != 409 {
		t.Errorf("posse errada: %d", st)
	}
	if st, out := e.call("POST", base+"/finish", tok, res); st != 200 {
		t.Fatalf("concluir: %d %v", st, out)
	}
	s := e.waitSong(tok, id, StatusSucceeded)
	if len(s["stems"].([]any)) != len(stemOrder) || s["bpm"].(float64) != 134 || s["key"] != "G" || s["durationSec"].(float64) != 200 {
		t.Errorf("música pronta: %v", s)
	}
	if n, _ := e.app.store.JobExists(context.Background(), jobID(kindSeparate, id)); n {
		t.Error("o trabalho ficou na fila")
	}

	// o mesmo arquivo: reaproveitado para o dono, nunca para outra pessoa
	e.app.macs.forget(e.owner(id))
	if again := e.upload(tok, audio("um"), "b.mp3"); again["status"] != StatusSucceeded {
		t.Errorf("mesmo dono deveria reaproveitar: %v", again["status"])
	}
	if other := e.upload(tokB, audio("um"), "c.mp3"); other["status"] != StatusProcessing {
		t.Errorf("faixas de um app foram para outra pessoa: %v", other["status"])
	}
}

func (e *env) owner(id string) string {
	s, _ := e.app.store.SongByID(context.Background(), id)
	return s.UserID
}

func TestServerTakesOverWhenMacCloses(t *testing.T) {
	old, idle := leaseTTL, macIdleAfter
	defer func() { leaseTTL, macIdleAfter = old, idle }()
	leaseTTL, macIdleAfter = 120*time.Millisecond, 100*time.Millisecond
	e := newEnv(t)
	tok := e.login("a")
	e.sep.hold.Store(true)
	id := e.upload(tok, audio("dois"), "a.mp3")["id"].(string)
	base := e.claim(tok, id)
	e.sep.hold.Store(false)
	e.waitSong(tok, id, StatusSucceeded)
	if st, _ := e.call("POST", base+"/stems/vocals", tok, mp3("x")); st != 409 {
		t.Errorf("Mac atrasado: %d", st)
	}
}

func TestMacGivesUpAndServerWaitsForActiveMac(t *testing.T) {
	deferCheck := macDeferCheck
	defer func() { macDeferCheck = deferCheck }()
	macDeferCheck = 30 * time.Millisecond
	e := newEnv(t)
	tok := e.login("a")
	e.app.macs.touch(e.owner(e.upload(tok, audio("zero"), "z.mp3")["id"].(string)))
	id := e.upload(tok, audio("tres"), "a.mp3")["id"].(string)
	started := e.sep.started.Load()
	time.Sleep(150 * time.Millisecond)
	if _, out := e.call("GET", "/v1/songs/"+id, tok, nil); out["song"].(map[string]any)["status"] != StatusProcessing {
		t.Fatalf("o servidor não esperou o Mac (%d separações): %v", started, out)
	}
	base := e.claim(tok, id)
	if st, _ := e.call("POST", base+"/release", tok, map[string]any{}); st != 200 {
		t.Fatalf("devolver: %d", st)
	}
	// devolvida: o servidor separa mesmo com o Mac ativo, e o Mac não a pega de novo
	if st, _ := e.call("POST", "/v1/songs/"+id+"/separation", tok, nil); st != 409 {
		t.Errorf("pegou de novo: %d", st)
	}
	e.waitSong(tok, id, StatusSucceeded)
}

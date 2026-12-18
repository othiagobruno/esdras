package main

import (
	"context"
	"crypto/subtle"
	"log"
	"net/http"
	"time"
)

// O vigia roda em segundo plano, uma vez por minuto, e conserta o que ficou pelo caminho:
// músicas sem trabalho na fila, renderizações órfãs e cache que ninguém usa mais.

const (
	janitorEvery = time.Minute
	stuckAfter   = 2 * time.Minute // tempo parado sem trabalho na fila até o vigia agir
	maxRestarts  = 2               // vezes que o vigia recoloca a mesma música na fila
)

func (a *App) janitor(ctx context.Context) {
	t := time.NewTimer(20 * time.Second)
	defer t.Stop()
	var lastCleanup time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		a.rescueSongs(ctx)
		a.failOrphanRenders(ctx)
		if time.Since(lastCleanup) > time.Hour {
			lastCleanup = time.Now()
			a.purgeRenders(ctx)
			a.files.sweepTmp()
		}
		t.Reset(janitorEvery)
	}
}

// rescueSongs recoloca na fila as músicas que deveriam estar andando e não têm trabalho
// (o servidor caiu entre um passo e outro, por exemplo). Depois de maxRestarts, desiste.
func (a *App) rescueSongs(ctx context.Context) {
	songs, err := a.store.StuckSongs(ctx, nowMs()-stuckAfter.Milliseconds(), 50)
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("vigia: %v", err)
		}
		return
	}
	for _, s := range songs {
		if s.Restarts >= maxRestarts {
			a.failSong(ctx, s, "O processamento parou de responder. Toque em tentar de novo.", "")
			continue
		}
		s.Restarts++
		log.Printf("vigia: música %s parada em %q sem trabalho na fila; recolocando (%d)", s.ID, s.Status, s.Restarts)
		switch {
		case s.OriginalKey != "" && a.files.Exists(s.OriginalKey):
			err = a.startSeparation(ctx, s)
		case s.Source == "youtube" && s.SourceID != "":
			s.OriginalKey = ""
			s.Status = StatusFailed // força a gravação do novo estado (e do contador de reinícios)
			err = a.enqueueYouTube(ctx, []*Song{s})
		default:
			a.failSong(ctx, s, "O arquivo original não está mais no servidor. Envie a música de novo.", "")
		}
		if err != nil {
			log.Printf("vigia: recolocar %s: %v", s.ID, err)
		}
	}
}

func (a *App) failOrphanRenders(ctx context.Context) {
	renders, err := a.store.OrphanRenders(ctx, nowMs()-stuckAfter.Milliseconds(), 50)
	if err != nil {
		return
	}
	for _, rd := range renders {
		rd.Status = "failed"
		rd.Error = "O processamento foi interrompido. Tente novamente."
		_ = a.store.SaveRender(ctx, rd)
	}
}

// purgeRenders apaga tons e mixes que ninguém usa há RENDER_TTL_DAYS (são refeitos sob demanda).
func (a *App) purgeRenders(ctx context.Context) {
	before := nowMs() - int64(a.cfg.RenderTTLDays)*24*int64(time.Hour/time.Millisecond)
	renders, err := a.store.UnusedRenders(ctx, before, 200)
	if err != nil {
		return
	}
	for _, rd := range renders {
		a.removeRenderFiles(rd)
		_ = a.store.DeleteRender(ctx, rd.ID)
	}
	if len(renders) > 0 {
		log.Printf("vigia: %d renderização(ões) sem uso apagada(s)", len(renders))
	}
}

// internalAuth confere o token dos pedidos internos (painel de estatísticas).
func (a *App) internalAuth(r *http.Request) bool {
	tok := r.Header.Get("X-Internal-Token")
	return a.cfg.InternalToken != "" && subtle.ConstantTimeCompare([]byte(tok), []byte(a.cfg.InternalToken)) == 1
}

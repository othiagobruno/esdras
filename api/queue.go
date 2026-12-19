package main

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"sync"
	"time"
)

// Fila de trabalhos guardada no SQLite: sobrevive a reinícios, roda poucos trabalhos por vez
// (o servidor é compartilhado) e reveza entre os usuários.

const (
	kindDownload = "download"
	kindSeparate = "separate"
	kindRender   = "render"
)

type Job struct {
	ID        string
	Kind      string
	Ref       string
	Owner     string
	Payload   string
	Attempts  int
	RunAt     int64
	CreatedAt int64

	prevTurn int64 // vez do dono antes deste trabalho ser pego (ver GiveTurnBack)
}

func jobID(kind, ref string) string { return kind + ":" + ref }

// ---------- store ----------

// EnqueueJob põe (ou repõe) um trabalho na fila. Repor não muda o lugar dele na fila.
func (s *Store) EnqueueJob(ctx context.Context, kind, ref, owner, payload string, delay time.Duration) error {
	now := nowMs()
	_, err := s.db.ExecContext(ctx, `INSERT INTO jobs (id, kind, ref, owner, payload, state, attempts, run_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, owner = excluded.owner, state = 'queued',
			attempts = 0, run_at = excluded.run_at, updated_at = excluded.updated_at`,
		jobID(kind, ref), kind, ref, owner, payload, now+delay.Milliseconds(), s.stamp(), now)
	return err
}

// stamp devolve um carimbo de tempo (ms) sempre crescente: trabalhos enfileirados no mesmo
// milissegundo (uma playlist inteira) mantêm a ordem em que chegaram.
func (s *Store) stamp() int64 {
	for {
		last := s.lastStamp.Load()
		next := max(nowMs(), last+1)
		if s.lastStamp.CompareAndSwap(last, next) {
			return next
		}
	}
}

// Ordem da fila: rodízio entre usuários. Roda primeiro o trabalho de quem foi atendido há mais
// tempo (queue_turns guarda a última vez de cada dono); do mesmo dono, o mais antigo. Assim uma
// playlist de 100 músicas não trava quem mandou uma só.
const jobOrder = `COALESCE(t.served_at, 0) ASC, j.created_at ASC, j.id ASC`

// ClaimJob pega o próximo trabalho pronto do tipo, marca como "running" e anota a vez do dono.
func (s *Store) ClaimJob(ctx context.Context, kind string) (*Job, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := nowMs()
	var j Job
	err = tx.QueryRowContext(ctx, `SELECT j.id, j.kind, j.ref, j.owner, j.payload, j.attempts, j.run_at, j.created_at,
			COALESCE(t.served_at, 0)
		FROM jobs j LEFT JOIN queue_turns t ON t.kind = j.kind AND t.owner = j.owner
		WHERE j.kind = ? AND j.state = 'queued' AND j.run_at <= ?
		ORDER BY `+jobOrder+` LIMIT 1`, kind, now).
		Scan(&j.ID, &j.Kind, &j.Ref, &j.Owner, &j.Payload, &j.Attempts, &j.RunAt, &j.CreatedAt, &j.prevTurn)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE jobs SET state = 'running', updated_at = ? WHERE id = ?`, now, j.ID); err != nil {
		return nil, err
	}
	if err := setTurn(ctx, tx, kind, j.Owner, s.stamp()); err != nil {
		return nil, err
	}
	return &j, tx.Commit()
}

type execer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

func setTurn(ctx context.Context, db execer, kind, owner string, at int64) error {
	_, err := db.ExecContext(ctx, `INSERT INTO queue_turns (kind, owner, served_at) VALUES (?, ?, ?)
		ON CONFLICT(kind, owner) DO UPDATE SET served_at = excluded.served_at`, kind, owner, at)
	return err
}

// GiveTurnBack devolve a vez ao dono de um trabalho que só esperou (não fez nada): ele não
// deve ir para o fim do rodízio por isso.
func (s *Store) GiveTurnBack(ctx context.Context, j *Job) error {
	return setTurn(ctx, s.db, j.Kind, j.Owner, j.prevTurn)
}

// FinishJob e RequeueJob só mexem no trabalho se ele ainda está "running": se alguém o
// recolocou na fila enquanto rodava (tentar de novo), o novo pedido não se perde.
func (s *Store) FinishJob(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM jobs WHERE id = ? AND state = 'running'`, id)
	return err
}

// RequeueJob devolve o trabalho à fila para rodar depois de `delay`.
func (s *Store) RequeueJob(ctx context.Context, id string, attempts int, delay time.Duration) error {
	now := nowMs()
	_, err := s.db.ExecContext(ctx, `UPDATE jobs SET state = 'queued', attempts = ?, run_at = ?, updated_at = ?
		WHERE id = ? AND state = 'running'`, attempts, now+delay.Milliseconds(), now, id)
	return err
}

// RecoverJobs devolve à fila o que estava rodando quando o servidor parou.
func (s *Store) RecoverJobs(ctx context.Context) (int64, error) {
	res, err := s.db.ExecContext(ctx, `UPDATE jobs SET state = 'queued', run_at = ?, updated_at = ? WHERE state = 'running'`, nowMs(), nowMs())
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func (s *Store) JobExists(ctx context.Context, id string) (bool, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM jobs WHERE id = ?`, id).Scan(&n)
	return n > 0, err
}

// DeleteJobsOf apaga os trabalhos de uma música: download, separação e renderizações.
func (s *Store) DeleteJobsOf(ctx context.Context, songID string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM jobs WHERE (ref = ? AND kind IN (?, ?)) OR (kind = ? AND ref LIKE ? ESCAPE '\')`,
		songID, kindDownload, kindSeparate, kindRender, songID+`:%`)
	return err
}

// nextJobDelay diz quanto falta para o próximo trabalho do tipo ficar pronto (ok=false: fila vazia).
func (s *Store) nextJobDelay(ctx context.Context, kind string) (time.Duration, bool) {
	var at sql.NullInt64
	if err := s.db.QueryRowContext(ctx, `SELECT MIN(run_at) FROM jobs WHERE kind = ? AND state = 'queued'`, kind).Scan(&at); err != nil || !at.Valid {
		return 0, false
	}
	d := time.Duration(at.Int64-nowMs()) * time.Millisecond
	if d < 0 {
		d = 0
	}
	return d, true
}

// QueuePositions devolve, para cada trabalho do tipo, quantos estão na frente dele
// (os que já rodam contam; quem está rodando fica com 0; os que um Mac está separando não entram). Simula o mesmo rodízio do ClaimJob.
func (s *Store) QueuePositions(ctx context.Context, kind string) (map[string]int, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT j.ref, j.owner, j.state, COALESCE(t.served_at, 0)
		FROM jobs j LEFT JOIN queue_turns t ON t.kind = j.kind AND t.owner = j.owner
		WHERE j.kind = ? AND NOT (j.state = 'queued' AND j.payload LIKE ? AND j.run_at > ?)
		ORDER BY j.created_at, j.id`, kind, leasePrefix+"%", nowMs())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]int{}
	waiting := map[string][]string{} // dono -> trabalhos em espera, do mais antigo ao mais novo
	turn := map[string]int64{}
	owners := []string{}
	ahead, clock := 0, int64(0)
	for rows.Next() {
		var ref, owner, state string
		var served int64
		if err := rows.Scan(&ref, &owner, &state, &served); err != nil {
			return nil, err
		}
		clock = max(clock, served)
		if state == "running" {
			out[ref] = 0
			ahead++
			continue
		}
		if _, ok := waiting[owner]; !ok {
			owners = append(owners, owner) // já na ordem do trabalho mais antigo de cada dono
			turn[owner] = served
		}
		waiting[owner] = append(waiting[owner], ref)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for {
		next := ""
		for _, o := range owners {
			if len(waiting[o]) > 0 && (next == "" || turn[o] < turn[next]) {
				next = o
			}
		}
		if next == "" {
			return out, nil
		}
		out[waiting[next][0]] = ahead
		waiting[next] = waiting[next][1:]
		ahead++
		clock++
		turn[next] = clock
	}
}

// ---------- execução ----------

// outcome é o que o trabalho pede à fila quando termina.
type outcome struct {
	retry    bool
	delay    time.Duration
	attempts int // novo valor do contador de tentativas (só com retry)
}

// waited diz se o trabalho só esperou (voltou à fila sem gastar tentativa).
func (o outcome) waited(j *Job) bool { return o.retry && o.attempts == j.Attempts }

var done = outcome{}

func retryIn(d time.Duration, attempts int) outcome {
	return outcome{retry: true, delay: d, attempts: attempts}
}

type jobHandler func(ctx context.Context, j *Job) outcome

type Queue struct {
	store  *Store
	wake   map[string]chan struct{}
	wg     sync.WaitGroup
	closed chan struct{}
}

func newQueue(store *Store) *Queue {
	return &Queue{store: store, closed: make(chan struct{}), wake: map[string]chan struct{}{
		kindDownload: make(chan struct{}, 1),
		kindSeparate: make(chan struct{}, 1),
		kindRender:   make(chan struct{}, 1),
	}}
}

// Enqueue grava o trabalho e acorda o executor do tipo.
func (q *Queue) Enqueue(ctx context.Context, kind, ref, owner, payload string, delay time.Duration) error {
	if err := q.store.EnqueueJob(ctx, kind, ref, owner, payload, delay); err != nil {
		return err
	}
	q.poke(kind)
	return nil
}

func (q *Queue) poke(kind string) {
	select {
	case q.wake[kind] <- struct{}{}:
	default:
	}
}

// Run executa até `concurrency` trabalhos do tipo ao mesmo tempo, até o contexto ser cancelado.
// Sem trabalho, dorme até alguém enfileirar ou até a hora da próxima tentativa agendada —
// não fica consultando o banco à toa.
func (q *Queue) Run(ctx context.Context, kind string, concurrency int, h jobHandler) {
	slots := make(chan struct{}, concurrency)
	q.wg.Add(1)
	go func() {
		defer q.wg.Done()
		for {
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			j, err := q.store.ClaimJob(ctx, kind)
			if err != nil || j == nil {
				<-slots
				if err != nil && ctx.Err() == nil {
					log.Printf("fila %s: %v", kind, err)
				}
				wait := 5 * time.Minute
				if d, ok := q.store.nextJobDelay(ctx, kind); ok && d < wait {
					wait = d
				}
				if err != nil || wait < 250*time.Millisecond {
					wait = max(wait, 250*time.Millisecond)
				}
				t := time.NewTimer(wait)
				select {
				case <-ctx.Done():
					t.Stop()
					return
				case <-q.wake[kind]:
					t.Stop()
				case <-t.C:
				}
				continue
			}
			q.wg.Add(1)
			go func() {
				defer q.wg.Done()
				defer func() { <-slots; q.poke(kind) }()
				q.exec(ctx, j, h)
			}()
		}
	}()
}

func (q *Queue) exec(ctx context.Context, j *Job, h jobHandler) {
	var out outcome
	func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("trabalho %s entrou em pânico: %v", j.ID, r)
				out = retryIn(30*time.Second, j.Attempts+1)
			}
		}()
		out = h(ctx, j)
	}()
	// o servidor está parando: o trabalho fica "running" e volta à fila na próxima partida
	if ctx.Err() != nil {
		return
	}
	bg, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var err error
	if out.retry {
		err = q.store.RequeueJob(bg, j.ID, out.attempts, out.delay)
		if out.waited(j) {
			_ = q.store.GiveTurnBack(bg, j)
		}
	} else {
		err = q.store.FinishJob(bg, j.ID)
	}
	if err != nil {
		log.Printf("fila: gravar fim de %s: %v", j.ID, err)
	}
}

// Wait espera os trabalhos em andamento pararem (com limite de tempo).
func (q *Queue) Wait(limit time.Duration) {
	finished := make(chan struct{})
	go func() { q.wg.Wait(); close(finished) }()
	select {
	case <-finished:
	case <-time.After(limit):
	}
}

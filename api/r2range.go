package main

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"syscall/js"

	"github.com/syumai/workers-go/cloudflare"
)

// Leitura parcial do R2 (HTTP Range). O workers-go não expõe as opções de range do
// R2 `get`, então chamamos o binding JS diretamente. Sem isso o navegador (web / app do
// Mac) não consegue pular para outro ponto da música: o áudio volta para o início.

func awaitJS(p js.Value) (js.Value, error) {
	type result struct {
		v   js.Value
		err error
	}
	ch := make(chan result, 1)
	var then, catch js.Func
	then = js.FuncOf(func(_ js.Value, args []js.Value) any {
		ch <- result{v: args[0]}
		then.Release()
		catch.Release()
		return nil
	})
	catch = js.FuncOf(func(_ js.Value, args []js.Value) any {
		ch <- result{err: errors.New(args[0].Call("toString").String())}
		then.Release()
		catch.Release()
		return nil
	})
	p.Call("then", then).Call("catch", catch)
	r := <-ch
	return r.v, r.err
}

// parseRange interpreta "bytes=a-b", "bytes=a-" e "bytes=-n" (um único intervalo).
func parseRange(h string, size int64) (start, end int64, ok bool) {
	spec, found := strings.CutPrefix(strings.TrimSpace(h), "bytes=")
	if !found || strings.Contains(spec, ",") || size <= 0 {
		return 0, 0, false
	}
	a, b, found := strings.Cut(spec, "-")
	if !found {
		return 0, 0, false
	}
	a, b = strings.TrimSpace(a), strings.TrimSpace(b)
	switch {
	case a == "" && b != "":
		n, err := strconv.ParseInt(b, 10, 64)
		if err != nil || n <= 0 {
			return 0, 0, false
		}
		if n > size {
			n = size
		}
		return size - n, size - 1, true
	case a != "":
		s, err := strconv.ParseInt(a, 10, 64)
		if err != nil || s < 0 || s >= size {
			return 0, 0, false
		}
		e := size - 1
		if b != "" {
			v, err := strconv.ParseInt(b, 10, 64)
			if err != nil || v < s {
				return 0, 0, false
			}
			if v < e {
				e = v
			}
		}
		return s, e, true
	}
	return 0, 0, false
}

// serveRange responde 206 com o trecho pedido. Retorna false se não for um pedido de range.
func serveRange(w http.ResponseWriter, r *http.Request, key string, size int64, ct, etag string) (bool, error) {
	h := r.Header.Get("Range")
	if h == "" {
		return false, nil
	}
	start, end, ok := parseRange(h, size)
	if !ok {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", size))
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return true, nil
	}
	b := cloudflare.GetBinding("BUCKET")
	obj := js.Global().Get("Object")
	rng := obj.New()
	rng.Set("offset", start)
	rng.Set("length", end-start+1)
	opts := obj.New()
	opts.Set("range", rng)
	v, err := awaitJS(b.Call("get", key, opts))
	if err != nil {
		return true, err
	}
	if v.IsNull() || v.IsUndefined() {
		return true, errNotFound("arquivo não encontrado")
	}
	ab, err := awaitJS(v.Call("arrayBuffer"))
	if err != nil {
		return true, err
	}
	u8 := js.Global().Get("Uint8Array").New(ab)
	data := make([]byte, u8.Length())
	js.CopyBytesToGo(data, u8)
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, start+int64(len(data))-1, size))
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.Header().Set("Cache-Control", "private, max-age=3600")
	if etag != "" {
		w.Header().Set("ETag", etag)
	}
	w.WriteHeader(http.StatusPartialContent)
	_, err = w.Write(data)
	return true, err
}

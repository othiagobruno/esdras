package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Storage guarda os áudios em disco (volume). Tudo é gravado e lido em fluxo: nenhum arquivo
// passa inteiro pela memória, e os downloads saem direto do disco (sendfile).
//
//	originals/<songId>.<ext>          áudio enviado ou baixado
//	stems/<songId>/<stem>.mp3         faixas separadas
//	stems/<songId>/p<n>/<stem>.mp3    faixas em outro tom
//	mixes/<songId>/<param>.mp3        mix exportado
type Storage struct {
	root string
	tmp  string
}

var (
	errTooLarge = errors.New("arquivo maior que o limite")
	keyRe       = regexp.MustCompile(`^(originals|stems|mixes)/[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+){0,2}$`)
)

func newStorage(root string) (*Storage, error) {
	s := &Storage{root: root, tmp: filepath.Join(root, ".tmp")}
	// sobras de gravações interrompidas por um reinício
	_ = os.RemoveAll(s.tmp)
	if err := os.MkdirAll(s.tmp, 0o755); err != nil {
		return nil, err
	}
	return s, nil
}

// path valida a chave (sem "..", só os prefixos conhecidos) e devolve o caminho no disco.
func (s *Storage) path(key string) (string, error) {
	if !keyRe.MatchString(key) || strings.Contains(key, "..") || path.Clean(key) != key {
		return "", fs.ErrNotExist
	}
	return filepath.Join(s.root, filepath.FromSlash(key)), nil
}

// Put grava o conteúdo de r na chave, de forma atômica (arquivo temporário + rename), e devolve
// o tamanho e o sha256. maxBytes <= 0 significa sem limite.
func (s *Storage) Put(key string, r io.Reader, maxBytes int64) (int64, string, error) {
	dst, err := s.path(key)
	if err != nil {
		return 0, "", fmt.Errorf("chave inválida: %q", key)
	}
	f, err := os.CreateTemp(s.tmp, "put-*")
	if err != nil {
		return 0, "", err
	}
	tmp := f.Name()
	ok := false
	defer func() {
		if !ok {
			f.Close()
			os.Remove(tmp)
		}
	}()
	h := sha256.New()
	src := r
	if maxBytes > 0 {
		src = io.LimitReader(r, maxBytes+1)
	}
	n, err := io.Copy(io.MultiWriter(f, h), src)
	if err != nil {
		return 0, "", err
	}
	if maxBytes > 0 && n > maxBytes {
		return 0, "", errTooLarge
	}
	if err := f.Close(); err != nil {
		return 0, "", err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return 0, "", err
	}
	if err := os.Rename(tmp, dst); err != nil {
		return 0, "", err
	}
	ok = true
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

func (s *Storage) Open(key string) (*os.File, os.FileInfo, error) {
	p, err := s.path(key)
	if err != nil {
		return nil, nil, err
	}
	f, err := os.Open(p)
	if err != nil {
		return nil, nil, err
	}
	st, err := f.Stat()
	if err != nil || st.IsDir() {
		f.Close()
		return nil, nil, fs.ErrNotExist
	}
	return f, st, nil
}

func (s *Storage) Exists(key string) bool {
	p, err := s.path(key)
	if err != nil {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && !st.IsDir() && st.Size() > 0
}

func (s *Storage) Delete(key string) {
	if p, err := s.path(key); err == nil {
		_ = os.Remove(p)
	}
}

// DeleteTree apaga uma pasta inteira (ex.: "stems/<songId>").
func (s *Storage) DeleteTree(key string) {
	if p, err := s.path(key); err == nil {
		_ = os.RemoveAll(p)
	}
}

// Link faz dst apontar para o mesmo arquivo de src (hard link): não ocupa disco de novo e cada
// música pode ser apagada sem afetar a outra. Cai para uma cópia se o sistema não permitir links.
func (s *Storage) Link(srcKey, dstKey string) error {
	src, err := s.path(srcKey)
	if err != nil {
		return err
	}
	dst, err := s.path(dstKey)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	_ = os.Remove(dst)
	if err := os.Link(src, dst); err == nil {
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	_, _, err = s.Put(dstKey, in, 0)
	return err
}

// Usage soma o espaço ocupado (bytes) e o número de arquivos.
func (s *Storage) Usage() (bytes int64, files int) {
	_ = filepath.WalkDir(s.root, func(_ string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if info, err := d.Info(); err == nil {
			bytes += info.Size()
			files++
		}
		return nil
	})
	return
}

// sweepTmp apaga temporários esquecidos há mais de um dia.
func (s *Storage) sweepTmp() {
	entries, err := os.ReadDir(s.tmp)
	if err != nil {
		return
	}
	for _, e := range entries {
		if info, err := e.Info(); err == nil && time.Since(info.ModTime()) > 24*time.Hour {
			_ = os.Remove(filepath.Join(s.tmp, e.Name()))
		}
	}
}

var extTypes = map[string]string{
	".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".aac": "audio/aac",
	".flac": "audio/flac", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".mp4": "video/mp4", ".webm": "audio/webm",
}

func contentTypeOf(key string) string {
	if ct, ok := extTypes[strings.ToLower(path.Ext(key))]; ok {
		return ct
	}
	return "application/octet-stream"
}

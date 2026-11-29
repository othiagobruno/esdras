package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"

	"github.com/esdras/esdras-api/internal/core"
	"github.com/syumai/workers-go/cloudflare/fetch"
)

const replicateAPI = "https://api.replicate.com/v1"

type Replicate struct {
	token   string
	model   string
	version string
	mu      sync.Mutex
}

var cachedVersion string

func (r *Replicate) do(ctx context.Context, method, url string, body any, out any) error {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	req, err := fetch.NewRequest(ctx, method, url, rd)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+r.token)
	req.Header.Set("Content-Type", "application/json")
	res, err := fetch.NewClient().Do(req, nil)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(res.Body)
	if res.StatusCode >= 300 {
		return fmt.Errorf("replicate %s %s: %d %s", method, url, res.StatusCode, string(data))
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}

// resolveVersion returns the configured version or the model's latest version.
func (r *Replicate) resolveVersion(ctx context.Context) (string, error) {
	if r.version != "" {
		return r.version, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if cachedVersion != "" {
		return cachedVersion, nil
	}
	var m struct {
		LatestVersion *struct {
			ID string `json:"id"`
		} `json:"latest_version"`
	}
	if err := r.do(ctx, http.MethodGet, replicateAPI+"/models/"+r.model, nil, &m); err != nil {
		return "", err
	}
	if m.LatestVersion == nil || m.LatestVersion.ID == "" {
		return "", errors.New("modelo do Replicate sem versão publicada")
	}
	cachedVersion = m.LatestVersion.ID
	return cachedVersion, nil
}

func (r *Replicate) CreatePrediction(ctx context.Context, audioURL, demucsModel, webhook string) (*core.Prediction, error) {
	version, err := r.resolveVersion(ctx)
	if err != nil {
		return nil, err
	}
	body := map[string]any{
		"version": version,
		"input": map[string]any{
			"audio":         audioURL,
			"model_name":    demucsModel,
			"output_format": "mp3",
			"mp3_bitrate":   256,
			"clip_mode":     "rescale",
			"shifts":        1,
			"overlap":       0.25,
		},
	}
	if webhook != "" {
		body["webhook"] = webhook
		body["webhook_events_filter"] = []string{"completed"}
	}
	var p core.Prediction
	if err := r.do(ctx, http.MethodPost, replicateAPI+"/predictions", body, &p); err != nil {
		return nil, err
	}
	return &p, nil
}

func (r *Replicate) GetPrediction(ctx context.Context, id string) (*core.Prediction, error) {
	var p core.Prediction
	if err := r.do(ctx, http.MethodGet, replicateAPI+"/predictions/"+id, nil, &p); err != nil {
		return nil, err
	}
	return &p, nil
}

func (r *Replicate) Cancel(ctx context.Context, id string) error {
	return r.do(ctx, http.MethodPost, replicateAPI+"/predictions/"+id+"/cancel", nil, nil)
}

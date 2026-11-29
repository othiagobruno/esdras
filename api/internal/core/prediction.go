package core

import (
	"encoding/json"
	"regexp"
	"strconv"
)

type Prediction struct {
	ID     string          `json:"id"`
	Status string          `json:"status"` // starting | processing | succeeded | failed | canceled
	Output json.RawMessage `json:"output"`
	Error  any             `json:"error"`
	Logs   string          `json:"logs"`
}

// Outputs returns stem name -> URL, ignoring empty stems.
func (p *Prediction) Outputs() map[string]string {
	out := map[string]string{}
	var m map[string]*string
	if err := json.Unmarshal(p.Output, &m); err == nil {
		for k, v := range m {
			if v != nil && *v != "" {
				out[k] = *v
			}
		}
	}
	return out
}

func (p *Prediction) ErrorText() string {
	if p.Error == nil {
		return ""
	}
	if s, ok := p.Error.(string); ok {
		return s
	}
	b, _ := json.Marshal(p.Error)
	return string(b)
}

var progressRe = regexp.MustCompile(`(\d{1,3})%\|`)

// Progress parses the last tqdm percentage written to the logs.
func (p *Prediction) Progress() int64 {
	m := progressRe.FindAllStringSubmatch(p.Logs, -1)
	if len(m) == 0 {
		return 0
	}
	v, _ := strconv.Atoi(m[len(m)-1][1])
	if v > 100 {
		v = 100
	}
	return int64(v)
}

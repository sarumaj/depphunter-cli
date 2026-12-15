package graph

import (
	"bufio"
	"encoding/json"
	"io"
	"time"
)

// EncodeJSON writes g as json.Marshal would, byte for byte, but a node and an edge at
// a time, so that the whole document is never held: on a large tree it is as big as
// the graph itself, and building it in memory after an analysis the memory guard
// already stopped near its limit is what had the process killed. content, when not
// nil, is also written everything after the root and the time - the nodes, the edges
// and what the analysis left out - which is what fingerprints the graph.
//
// Implements: REQ-LANG-037
func EncodeJSON(w io.Writer, g *Graph, content io.Writer) error {
	out := bufio.NewWriterSize(w, 64<<10)
	body := io.Writer(out)
	if content != nil {
		body = io.MultiWriter(out, content)
	}
	head, err := json.Marshal(struct {
		Root        string    `json:"root"`
		GeneratedAt time.Time `json:"generatedAt"`
	}{g.Root, g.GeneratedAt})
	if err != nil {
		return err
	}
	out.Write(head[:len(head)-1]) // all but the closing brace
	out.WriteString(`,"nodes":`)
	if err := encodeList(body, g.Nodes); err != nil {
		return err
	}
	out.WriteString(`,"edges":`)
	if err := encodeList(body, g.Edges); err != nil {
		return err
	}
	if g.Partial != nil {
		out.WriteString(`,"partial":`)
		p, err := json.Marshal(g.Partial)
		if err != nil {
			return err
		}
		body.Write(p)
	}
	out.WriteByte('}')
	return out.Flush()
}

// encodeList writes items as a JSON array, one element at a time; nil is null, as
// json.Marshal writes a nil slice.
func encodeList[T any](w io.Writer, items []*T) error {
	if items == nil {
		_, err := io.WriteString(w, "null")
		return err
	}
	io.WriteString(w, "[")
	for i, item := range items {
		if i > 0 {
			io.WriteString(w, ",")
		}
		b, err := json.Marshal(item)
		if err != nil {
			return err
		}
		if _, err := w.Write(b); err != nil {
			return err
		}
	}
	_, err := io.WriteString(w, "]")
	return err
}

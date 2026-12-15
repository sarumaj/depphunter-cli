package graph

import (
	"bytes"
	"encoding/json"
	"testing"
	"time"
)

// What EncodeJSON streams is what json.Marshal builds, with and without nodes, and
// with and without what an analysis left out.
//
// Verifies: REQ-LANG-037
func TestEncodeJSONIsMarshal(t *testing.T) {
	at := time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC)
	for _, g := range []*Graph{
		{Root: "r", GeneratedAt: at, Edges: []*Edge{}},
		{Root: "<r&>", GeneratedAt: at, Nodes: []*Node{
			{ID: DirectoryID("."), Kind: KindDirectory, Name: "r", Path: ".", Omitted: 3},
			{ID: FileID("a.go"), Kind: KindFile, Name: "a.go", Path: "a.go", Parent: DirectoryID("."), LOC: 2},
		}, Edges: []*Edge{{From: FileID("a.go"), To: FileID("a.go"), Kind: EdgeImport, Line: 1}},
			Partial: &PartialAnalysis{Warnings: []string{"w"}, Files: 3, Stopped: "memory"}},
	} {
		want, err := json.Marshal(g)
		if err != nil {
			t.Fatal(err)
		}
		var got, content bytes.Buffer
		if err := EncodeJSON(&got, g, &content); err != nil {
			t.Fatal(err)
		}
		if got.String() != string(want) {
			t.Errorf("streamed\n %s\nmarshaled\n %s", got.String(), want)
		}
		// The content is the nodes, the edges and what was left out, as they appear
		// in the document: not the root or the time.
		if c := content.String(); c == "" || bytes.Contains(content.Bytes(), []byte("generatedAt")) {
			t.Errorf("content %s is not the nodes, edges and partial of the document", c)
		}
	}
}

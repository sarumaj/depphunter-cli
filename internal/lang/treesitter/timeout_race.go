//go:build race

package treesitter

// timeoutScale gives tree-sitter parsing headroom under Go's race detector, which
// slows pure-Go parsing ~10-15x and otherwise trips the 3 s bound during parallel CI runs.
const timeoutScale = 10

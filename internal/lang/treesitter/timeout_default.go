//go:build !race

package treesitter

// timeoutScale leaves parseTimeout at its 3 s production bound outside -race builds.
const timeoutScale = 1

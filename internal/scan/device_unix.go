//go:build unix

package scan

import (
	"io/fs"
	"syscall"
)

// device is the file system a file is on, as the operating system numbers it.
func device(info fs.FileInfo) (uint64, bool) {
	if s, ok := info.Sys().(*syscall.Stat_t); ok {
		return uint64(s.Dev), true //nolint:unconvert // int32 on some platforms
	}
	return 0, false
}

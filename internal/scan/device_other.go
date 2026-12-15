//go:build !unix

package scan

import "io/fs"

// device is unknown here, and the walk then does not tell one file system from another.
func device(fs.FileInfo) (uint64, bool) { return 0, false }

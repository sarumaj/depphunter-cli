//go:build !windows

package console

import "os"

// enableColor is true: a terminal outside Windows takes escape sequences as they are.
func enableColor(*os.File) bool { return true }

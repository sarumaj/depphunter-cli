package langtest

import "time"

// TimeLimit scales a wall-clock bound on a plugin's work to the build: the race
// detector combined with -covermode=atomic slows tight loops twentyfold and CI
// runs `go test -race -coverprofile` across all packages in parallel on shared
// runners. The bound keeps guarding a real regression (a grammar or a scanner
// gone quadratic takes far longer than twenty-five times).
func TimeLimit(limit time.Duration) time.Duration {
	return limit * raceFactor
}

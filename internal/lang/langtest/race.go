//go:build race

package langtest

// raceFactor is how much slower code runs under -race combined with
// -covermode=atomic (which CI's -coverprofile enables alongside -race) on shared
// runners.
const raceFactor = 25

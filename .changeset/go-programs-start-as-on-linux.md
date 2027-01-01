---
"@waffle-os/runtime": patch
---

A Go program from the SDK in `@waffle-os/runtime/tooling` starts as on Linux. When its standard input, output or error is closed, as after `2>&-`, it opens `/dev/null` in its place, so no warning ends up in the file that it writes. It knows time zones: `TZ`, `/etc/localtime`, `ZONEINFO` and every zone that Waffle has. The new `GO_MAXIMUM_PAGES` is the memory that a Go program may have at most, 3.75 GiB, for `privateMaximumPages` of `stageProgram`.

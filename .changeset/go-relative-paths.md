---
"@waffle-os/runtime": patch
---

In programs built with the Go SDK, relative paths start at the current folder itself instead of at its name, except when a file is opened. `os.Stat`, `os.Chmod`, `os.Mkdir`, `os.Rename` and the like now work when a folder above may not be searched, and can't reach another folder that takes the name of the current one.

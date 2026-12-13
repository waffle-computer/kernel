---
"@waffle-os/runtime": patch
---

PTYs now echo DEL as \`^?\` with control echo enabled. Canonical erase clears both columns of a displayed control character. With visual erase disabled, the terminal echoes the erase key instead.

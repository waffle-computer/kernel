---
"@waffle-os/runtime": patch
---

`scripts/build-wasi-libc.sh` works when it is called through a link, such as `node_modules/@waffle-os/runtime`. Before, it installed nothing and reported success.

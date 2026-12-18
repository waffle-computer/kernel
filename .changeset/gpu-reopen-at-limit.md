---
"@waffle-os/runtime": patch
---

A GPU connection that a program has closed no longer counts against the eight-connection limit or the GPU service's memory budget when the next connection opens. Before, an open that reached the service right after the close could be refused with `ENOMEM`.

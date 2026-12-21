---
"@waffle-os/runtime": patch
---

Grow the translated runtime network buffer in place via lazy-promoted resizable `ArrayBuffer` on unbounded runtimes while keeping exact-length copy growth on bounded runtimes.

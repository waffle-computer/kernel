---
"@waffle-os/runtime": patch
---

The loopback network is now plain TypeScript instead of a translated Rust module, so pages download less and hold no fixed buffers for it. When the page runs out of memory, one stream write returns what it had accepted or fails with `ENOBUFS`, and one datagram is dropped; other connections carry on. The `@waffle-os/runtime/network` entry point is gone. `@waffle-os/runtime/adapter/net` now exports `NetResolve`, `NetDatagramAssociation`, `NetDatagramEgress` and `NetDatagramTarget`.

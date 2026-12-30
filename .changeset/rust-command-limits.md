---
"@waffle-os/runtime": patch
---

The program verifier can check a private command against an explicit memory maximum in Wasm pages. It still expects 256 MiB by default. The Rust SDK uses this check for commands built with `--max-memory`.

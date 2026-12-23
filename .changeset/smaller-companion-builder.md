---
"@waffle-os/runtime": patch
---

The `wafflify.wasm` that pages download on the first fork of a prepared program is about 20% smaller. It builds the same code for forks, byte for byte. A damaged program is still refused, but the message can differ.

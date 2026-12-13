---
"@waffle-os/runtime": patch
---

Extend the private continuation fork probe with a live Wasm rewind checkpoint hook and interrupt witness so tests can deliver asynchronous signals during active Wasm rewind and observe the resulting fatal checkpoint return and Wasm trap.

---
"@waffle-os/runtime": patch
---

A page takes `kernel.wasm` and `kernel-lanes.wasm` only from its own build of the package, and names a file of another one in a `RuntimeFileError`. After such a file, an HTTP error or something else in its place, the next try goes past the browser's cache. So once the server is right, the page can start again without a reload.

If the Content Security Policy lets the page compile no WebAssembly, the start fails with the new reason `RuntimeFileFailure.FORBIDDEN`. Add `'wasm-unsafe-eval'` to the policy's `script-src`, and send that with the Worker scripts too.

A program with an adapter fails when its Worker can't start, and no longer waits for its own bytes first. The next one tries again. The `signal` of a program's `source` is aborted when its load fails, too.

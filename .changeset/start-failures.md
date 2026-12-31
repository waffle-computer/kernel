---
"@waffle-os/runtime": patch
---

A page takes `kernel.wasm` and `kernel-lanes.wasm` only from its own build of the package, and names a file of another one in a `RuntimeFileError`. After such a file, or something else in its place, the next try goes past the browser's cache. So once the server is right, the page can start again without a reload.

If the page's Content Security Policy forbids WebAssembly, the start fails with the new reason `RuntimeFileFailure.FORBIDDEN`. Add `'wasm-unsafe-eval'` to the policy's `script-src`, for the page and its Workers.

A program with an adapter fails when its Worker can't start, and no longer waits for its own bytes first. The next one tries again.

---
"@waffle-os/runtime": patch
---

A program's own JavaScript gets only the browser functions that are on a list. Everything else in its Worker is closed, also what later browsers add. An adapter can put something of its own in place of these names, a program can revoke only its own `blob:` addresses, and it can report only an end that a process can have.

`import()` still reaches the network unless the script of that Worker is served with a policy: `Content-Security-Policy: script-src https://site/adapter.js blob: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'`, with the exact addresses of the adapter's files.

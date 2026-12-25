---
"@waffle-os/runtime": patch
---

An app that Vite builds with `waffle()` starts a runtime without any file to copy: the runtime's Workers and `wafflify.wasm` come from the app's own build, each when it is needed. Without such a bundler, `createRuntime({ files: "./runtime/" })` says in which folder they lie, together with the list of the system's programs. Before, all of them had to be at the root of the site: a page that has them there now says `files: "/"`. The folder has to be on the page's own origin. `workspaces.eraseCorrupt()` takes the same option. When a Worker's file is missing, the error names its address.

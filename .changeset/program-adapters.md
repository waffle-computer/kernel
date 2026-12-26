---
"@waffle-os/runtime": patch
---

A page can register programs that bring JavaScript of their own. `runtime.registerAdapter(name, module)` names the module, and `registerProgram(path, { adapter: name, ... })` gives its default export to the program. The types are in `@waffle-os/runtime/adapter`. Links to such a program have the adapter too, and a copy, a file in its place or one that somebody has written to has none. When the module can't be loaded, the start fails with `ENOEXEC`, and `onError` says why. In a Vite app with `waffle()`, `import adapter from "./adapter.ts?worker&url"` names the module. Serve the runtime's `runner.js`, which Vite calls `assets/runner-<hash>.js`, with the `Content-Security-Policy` that `docs/guides/program-adapters.md` gives. Without it, the program's own JavaScript can make requests as the page's user, through `import()`.

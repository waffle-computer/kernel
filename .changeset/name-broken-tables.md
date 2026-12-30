---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, a runtime ends when the core finds that its own tables contradict each other. `onError` hears once which table and row it was, such as `Broken kernel table: entry without child at row 12`. Every waiting and every later call fails with the same error, `dispose()` too, because nobody can say then whether something was unsaved. Nothing more is written to the volume, so the next page opens it as the last save has left it. Before, programs went on with the broken tables, and what those said was saved. Pages still run the core in TypeScript, which doesn't look for this.

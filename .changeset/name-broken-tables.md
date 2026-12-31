---
"@waffle-os/runtime": patch
---

A runtime ends when the kernel finds that its own tables contradict each other. `onError` hears once which table it was, and which row when there is one, such as `Broken kernel table: entry without child at row 12`. Every waiting and every later call fails with the same error, `dispose()` too, because nobody can say then whether something was unsaved. Nothing more is written to the volume, so the next page opens it as the last save has left it. A program that is ended in the middle of a call never causes this.

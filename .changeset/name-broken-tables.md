---
"@waffle-os/runtime": patch
---

A runtime ends when the kernel finds that its own tables contradict each other. `onError` hears once which table it was, and which row when there is one, such as `Broken kernel table: entry without child at row 12`. Every waiting and every later call fails with the same error, `dispose()` too, because nobody can say then whether something was unsaved. No new save begins, but one that is already under way can still finish. So before you repeat a change, look at the files that the next page opens. A program that is ended in the middle of a call never causes this.

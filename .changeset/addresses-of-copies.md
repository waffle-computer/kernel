---
"@waffle-os/runtime": patch
---

A page finds the files of copies for `fork` that the program build has made, also for programs of packages, of `registerProgram()` and of `preparedReceipts`. The generated `<name>-prepared.ts` has their addresses in `prepared.copies`, and rows of `/programs/manifest.json` name them in `copies`. The program has the SHA-256 of each file, and the page runs no other content. If nobody names a file, or if it is missing or wrong, the page makes the copies itself. `onError` hears of a bad file.

A packed program says for which version of the runtime it was built. Another version refuses it with a message that says to build it again.

The command runner of the program build runs packed programs that need more memory than they have at first. Before, they ended with "function signature mismatch".

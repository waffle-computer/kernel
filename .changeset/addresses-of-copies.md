---
"@waffle-os/runtime": patch
---

The generated `<name>-prepared.ts` has the addresses of these files in `prepared.copies`, so programs of packages, `registerProgram()` and `preparedReceipts` find them. Rows of `/programs/manifest.json` name theirs in `copies`. If nobody names a file, or if it is missing or belongs to another build, the page makes the copies itself, and `onError` hears of the bad file.

A packed program says for which version of the runtime it was built. Another version refuses it with a message that says to build it again.

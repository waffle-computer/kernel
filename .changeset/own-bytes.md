---
"@waffle-os/runtime": patch
---

A page can change the bytes in a `Buffer` as soon as it has given them to `registerProgram`, to `linkedSource`, or to `write` of an open file or a stage. The runtime keeps its own copy, as it did with a `Uint8Array`. A program in a `Buffer` on shared memory can be installed too, and an answer that `egress.resolve` gives in a `Buffer` stays as it was.

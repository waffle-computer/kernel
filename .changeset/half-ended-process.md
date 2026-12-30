---
"@waffle-os/runtime": patch
---

The Rust kernel finishes the end of a process when the call that was ending it is cut off, for example by a full stack. Before, such a process kept its files open and its parent waited forever. The same holds for a process on its way to its next program, and for a burial that is cut off.

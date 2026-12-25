---
"@waffle-os/runtime": patch
---

A language engine that computes lets other programs run. When it asks the kernel whether to stop, with `runtime_proc.signal(0, 4)`, and its turn is over, the other programs of its Worker go first. Before, they stood still until the engine made another call or ended.

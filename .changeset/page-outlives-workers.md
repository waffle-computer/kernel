---
"@waffle-os/runtime": patch
---

In WebKit, the engine of Safari, a page can no longer crash when the runtime ends a Worker for programs or for the display in the very moment in which a message waits there. It has only been seen in tests whose Workers had more messages than the runtime's own. Programs that run JavaScript were safe before.

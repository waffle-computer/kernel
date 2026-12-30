---
"@waffle-os/runtime": patch
---

Programs that run JavaScript in their Worker's realm no longer harm each other. One can't keep the Worker that answers their calls from waking up, or fill its memory with signal handlers inside each other. Its process ends when its Worker does, also when the browser says nothing, and when a script throws an object without a text.

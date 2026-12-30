---
"@waffle-os/runtime": patch
---

Works around a crash of WebKit, the engine of Safari. It could end the whole page when the runtime ended a Worker that was computing while a message waited in a channel of its own. It has only been seen in tests, whose Workers had more such messages than the runtime's own. Programs that run JavaScript were safe before.

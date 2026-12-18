---
"@waffle-os/runtime": patch
---

A WebGPU connection can now hold 16,384 live objects instead of 4,096. Large programs such as Blender reached the old limit in ordinary use and could create nothing more. The guest WebGPU SDK has a limit of its own, so a program gets the larger one only after it is rebuilt with an SDK that raises it.

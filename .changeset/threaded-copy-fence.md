---
"@waffle-os/runtime": patch
---

Threaded programs now reserve 12 additional bytes of shared control memory per Worker. A thread waiting for filesystem input can acknowledge a job stop before data arrives. Threaded `fork()` remains unavailable.

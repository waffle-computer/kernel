---
"@waffle-os/runtime": patch
---

Programs that run at the same time start faster when that happens again. A Worker kept at most 12 instances and 30 MiB of ended programs, which is room for three `bash`. Eight `bash` scripts at once made it throw most of them away and build them again. For ten to twenty seconds it may now keep more, but with the programs that run no more than what ran in it at the same time. Other programs that start take that room.

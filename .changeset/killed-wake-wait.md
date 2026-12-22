---
"@waffle-os/runtime": patch
---

Let a kill end a program that waits for another Worker's slot or memory while it wakes or starts. If that Worker never left, the program's `result` never settled. A program whose notification relay ends while it falls asleep now wakes again.

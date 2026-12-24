---
"@waffle-os/runtime": patch
---

End a process once when it has several threads and both ends of its own terminal. The signal for the closed terminal came back to the process that was just ending, and then the whole system could stand still.

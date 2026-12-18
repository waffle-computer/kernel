---
"@waffle-os/runtime": patch
---

Stopping a booted system or a command no longer freezes the page while another Worker keeps changing the process directory. The page waited for the stop in a loop that went on at once whenever the directory had changed, so timers and Worker messages, including the stop report it waited for, ran only after the changes ended. Those loops now give the page a task turn on every pass.

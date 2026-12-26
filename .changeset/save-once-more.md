---
"@waffle-os/runtime": patch
---

What a program writes while a hidden tab saves for the last time is now saved by a second save, before another tab gets the workspace. The second save starts only if the first one succeeded and took less than 125 ms. Until now such a change stayed in the hidden tab's memory, and was lost if the browser ended that tab or another one changed the workspace. That can still happen to what a program writes during the second save.

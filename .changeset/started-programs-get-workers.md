---
"@waffle-os/runtime": patch
---

Programs that a page starts at the same moment get Workers of their own. The first Worker used to take all of them at once, so four programs that compute often shared one Worker for as long as they ran. A Worker whose program has ended also takes the next one that waits at once, instead of up to 4 ms later.

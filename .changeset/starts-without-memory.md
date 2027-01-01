---
"@waffle-os/runtime": patch
---

Many quick starts of programs with an adapter work in Chromium. Before, a program was refused with `ENOMEM` (126 in a shell) when about 120 others had ended within two seconds, if their Workers stood still at the end as those of Bun do. Chromium keeps the memory of such a Worker for that long. Now a program waits until there is memory again, for up to three seconds.

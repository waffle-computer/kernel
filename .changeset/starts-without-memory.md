---
"@waffle-os/runtime": patch
---

Many quick starts of programs with an adapter work in Chromium. Before, such a start was refused with `ENOMEM` (126 in a shell) when about 120 others had ended within two seconds, if their Workers stood still at the end as those of Bun do. Chromium keeps the memory of such a Worker for that long. Now the start of a program with an adapter asks the browser for memory again, as other starts do. While Workers that have been ended still have their memory, every start, `fork` and `exec` goes on asking for up to three seconds. A program with an adapter that a shell starts, or that another program goes on as with `exec`, always does so when it gets no memory. It used to end with 126 at once.

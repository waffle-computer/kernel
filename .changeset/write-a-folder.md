---
"@waffle-os/runtime": patch
---

In Node and Bun on Linux, programs can also change a folder of the computer that is mounted without `readOnly`: they write, make, rename and remove files, directories and links, set modes and dates, and lock files against each other. What they change is changed on the computer. They never give a file there the setuid or setgid bit, and make no FIFOs or sockets.

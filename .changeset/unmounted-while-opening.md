---
"@waffle-os/runtime": patch
---

In Node, a program could open a file in a mounted folder of the computer just as the page unmounted that folder. The kernel then freed the folder's row while the program still had it open. Now the program hears that the folder is gone (`ENOENT`).

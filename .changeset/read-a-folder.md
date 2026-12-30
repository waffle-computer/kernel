---
"@waffle-os/runtime": patch
---

In Node and Bun on Linux, `runtime.mounts.mount({ type: "host", hostPath, readOnly: true })` lets programs read a folder of the computer: its files, names and links, and programs in it can start. A link in the folder says a path of the programs' system, so nothing outside the folder can be reached. The page's own file calls answer `ENOTSUP` in the folder for now.

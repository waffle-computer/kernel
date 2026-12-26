---
"@waffle-os/runtime": patch
---

`writeFile` with `ifContent` fails with `EACCES` for a file that the page may write but not read. It compared the contents of such a file before, which told the page what is in it. `remove` with `ifContent` has always done so.

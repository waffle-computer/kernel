---
"@waffle-os/runtime": patch
---

A page needs less memory for installed programs that can fork, for example 5.8 MB less with bash and git. It keeps no second copy of their bytes any more. When a program's copies for `fork` can't be loaded, the page reads the program from its installed file. If that file was changed or deleted, the page calls the package's `source` once more, which has to bring the same bytes. If the package is uninstalled by then, that `fork` fails with `EIO`, and the program goes on.

---
"@waffle-os/runtime": patch
---

The page keeps no second copy of an installed program that can fork. When the program's copies for `fork` can't be loaded, the page reads its bytes from the installed file, or gets them from the package again.

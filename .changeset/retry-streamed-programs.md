---
"@waffle-os/runtime": patch
---

A read can use another installed package with the same bytes if the first source fails or the package is removed. If the compiler runs out of executable memory, the next start tries again. A failed preload also leaves the first start free to retry. An explicit preload retries a refused program and compiles programs already in the system image.

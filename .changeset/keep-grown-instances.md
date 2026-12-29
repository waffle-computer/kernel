---
"@waffle-os/runtime": patch
---

Workers can now reuse a program instance after its memory grows by up to 4 MiB. Repeated commands such as `sort` can avoid allocating a new memory and triggering garbage collection in WebKit. The total cache limit stays the same.

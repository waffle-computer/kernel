---
"@waffle-os/runtime": patch
---

A program with a JavaScript adapter writes up to 4 MiB into a file in one step. Two programs that append large records to the same file no longer cut each other's records.

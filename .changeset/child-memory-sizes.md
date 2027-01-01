---
"@waffle-os/runtime": patch
---

A program with threads that begins with more than 256 MiB can start more commands when the page has no room for its maximum twice. For the memory of a forked child, or of a parent that goes on after a fork, the runtime then asks for the next power of two above the program's present size before it asks for exactly that size. A program that grows between two forks can use one memory for its children again, instead of a new one for each.

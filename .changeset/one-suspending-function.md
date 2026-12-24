---
"@waffle-os/runtime": patch
---

The first commands of a page start faster in Firefox. Firefox needs 0.1 to 0.2 ms for each program instance that imports a suspending function, even when it is the same function again, and a program imported dozens of them. All programs of a Worker now share one suspending function behind a WebAssembly function, which costs them nothing to import.

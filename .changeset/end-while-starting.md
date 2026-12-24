---
"@waffle-os/runtime": patch
---

A page that ends the runtime while it is still starting gives all of its memory back. Before, a database connection that opened too late could keep the file system's tables.

---
"@waffle-os/runtime": patch
---

The Rust core now lets the page return a lock that a Worker acquired after being told to stop. Other programs can continue while the page waits for the Worker to exit.

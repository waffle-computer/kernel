---
"@waffle-os/runtime": patch
---

When the page can start Workers again after a failed start, waiting programs hear of it before the first new Worker is made. Sometimes they heard of it up to a quarter of a second later, and shared a busy Worker although a new one was on its way.

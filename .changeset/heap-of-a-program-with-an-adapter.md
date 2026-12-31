---
"@waffle-os/runtime": patch
---

A program with an adapter no longer slows down in Safari while its heap grows. WebKit copies all of a memory at each step once a page has several programs, and such a program grew by one small step at a time. It now grows ahead, as other programs do. All programs reach their declared maximum in a few steps.

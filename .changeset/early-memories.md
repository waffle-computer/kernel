---
"@waffle-os/runtime": patch
---

The first program with threads uses the shared memory that the page has made ahead for it. Before, nothing could use that memory, and the page made a second one.

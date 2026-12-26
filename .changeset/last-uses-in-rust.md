---
"@waffle-os/runtime": patch
---

The kernel's core in Rust now frees a deleted file itself when its last use ends, and also buries lost Workers itself. Neither needs TypeScript any more.

When a Worker is lost, the page now waits as long as it takes to close the files that this Worker had open for itself. It gave up after 10 seconds before, and the Worker's number was lost for good.

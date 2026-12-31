---
"@waffle-os/runtime": patch
---

The kernel frees a deleted file when its last use ends, and cleans up after a Worker that was lost.

When a Worker is lost, the page now waits as long as it takes to close the files that this Worker had open for itself. It gave up after 10 seconds before, and the Worker's number was lost for good.

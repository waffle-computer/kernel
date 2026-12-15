---
"@waffle-os/runtime": patch
---

Latch host page-runner containment failure whenever a page task outlives its host body teardown boundary so a late `task-end` settlement cannot clear `uncontainedPageWork()` and let `interruptedFinish` run `cleanup-finish` and mark `runComplete`.

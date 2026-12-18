---
"@waffle-os/runtime": patch
---

A page suite run no longer fails because its scratch folder was slow to remove. The page runner (`@waffle-os/runtime/testing/page-runner`) stopped waiting for the removal after 2 seconds, so on a busy machine a run in which every case passed could end with exit code 2. It now waits up to 20 seconds, which only catches a removal that hangs.

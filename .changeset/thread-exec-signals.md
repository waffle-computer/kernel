---
"@waffle-os/runtime": patch
---

When a secondary thread calls `exec`, the new program now starts with that thread's signal mask. It used to get the main thread's, so a program whose main thread had blocked every signal and called `pthread_exit` started with every signal blocked. Signals pending on the calling thread now stay pending in the new program instead of being dropped, and signals sent only to the old main thread end with it. A handler already due on the caller runs before the exec. Caught signals go back to their default action and ignored ones stay ignored, as before.

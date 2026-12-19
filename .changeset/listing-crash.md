---
"@waffle-os/runtime": patch
---

Disposing a runtime, or ending its start, no longer crashes the page now and then in WebKit 27.2. The browser crashed when a Worker was stopped while it waited for the next `entries()` result of an OPFS directory. Waffle now lists directories with `values()`, which does not crash.

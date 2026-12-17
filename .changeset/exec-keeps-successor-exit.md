---
"@waffle-os/runtime": patch
---

Keep a threaded `exec` from ending the process with status 1. A sibling thread that woke while the exec was being admitted could end with a status of its own, which became the process's before the new program ran. An exec refused because the process has a member process no longer disturbs its threads.

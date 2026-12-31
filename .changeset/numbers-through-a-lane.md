---
"@waffle-os/runtime": patch
---

A program that runs JavaScript now gets the right terminal calls. `openpty()` no longer makes the new terminal that of the session, so closing it doesn't end the program with SIGHUP, and `tcflush()` and `tcflow()` do what they are asked to instead of failing with EINVAL.

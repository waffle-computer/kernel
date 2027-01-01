---
"@waffle-os/runtime": patch
---

`setsockopt` takes `SO_RCVTIMEO` and `SO_SNDTIMEO` as Linux does. Microseconds below 0 or above 999,999 fail with `EDOM`. With seconds below 0, the calls that the option limits don't wait.

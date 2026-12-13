---
"@waffle-os/runtime": patch
---

After a Preview 1 program starts its first secondary thread, Waffle can keep one unused Worker ready for its next thread while thread capacity remains. It also acquires the Web Locks exit lock before queuing lifetime anchors so early-terminated Workers prove exit promptly without waiting for the 2 s backstop recheck.

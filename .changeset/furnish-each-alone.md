---
"@waffle-os/runtime": patch
---

A volume on which `/etc/hosts`, the machine's number or the time zones have no place still gets the others. Before, the first of them that failed kept out all that came after it.

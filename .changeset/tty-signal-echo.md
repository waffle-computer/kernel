---
"@waffle-os/runtime": patch
---

PTYs no longer add a newline after echoing an interrupt, quit or suspend key. With control echo enabled, DEL assigned to one of these signals displays as ^?.

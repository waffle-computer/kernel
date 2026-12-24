---
"@waffle-os/runtime": patch
---

A file that a program deletes or changes while another program's sync makes room on a nearly full disk stays that way, also when an earlier power cut had taken a save. The next page that opened the volume could undo the change, although the program had heard that it was saved.

---
"@waffle-os/runtime": patch
---

`tcflush` leaves the cursor of a terminal in its column, as on Linux. Before, a tab that was typed after it and taken back could wipe letters in front of it.

---
"@waffle-os/runtime": patch
---

Loading a large program takes less memory in the page. The buffer for a download has the size that the server says, and only the program's own bytes go to the Worker.

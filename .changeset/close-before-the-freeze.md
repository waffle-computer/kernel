---
"@waffle-os/runtime": patch
---

The disk Worker writes nothing more to a workspace once Chromium freezes the page. Up to version 160, Chromium could end the process of a page that it froze during a save, together with the page that was opened next. A page that was left closes its file and gives the workspace away before it is frozen, so a tab that waits for it isn't left waiting. A tab that is frozen in the background keeps it. Both save the rest when they go on.

---
"@waffle-os/runtime": patch
---

A tab that is busy no longer keeps a workspace from the other tabs. When the leading tab was hidden or closed, the browser could hand the workspace's lock to a waiting tab whose page was busy at that moment. Until that page had time again, no other tab could open the files, and a tab that came back to its running programs lost them. Only disk Workers ask for that lock now.

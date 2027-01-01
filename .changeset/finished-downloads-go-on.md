---
"@waffle-os/runtime": patch
---

A handler that brings the contents of a file could see its signal aborted although it had just delivered them. That happened when a program found the file filled before the page had finished with the download. Now a download that has delivered is never stopped, and the next program that wants the file shares it.

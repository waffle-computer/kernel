---
"@waffle-os/runtime": patch
---

Tabs that share a workspace agree sooner on who has it. A tab that you leave while its runtime starts gives the workspace up, also when it is set to keep it. A tab that you look at only for a moment no longer waits in line for the workspace after you have left it. And a tab that you come back to while it is still saving keeps the workspace, where before two tabs could say for up to two seconds that they lead. Tabs that follow no longer go back to the last leader when its page was busy and answers late.

A change that a program makes while its tab saves for the last time before it gives the workspace up is saved too. If you had left the tab, come back and left it again in that moment, or closed it, that change could be lost. And `presence.leave()` rejects with `OWNER_LOST` when its runtime could not save every file. It resolved before, and only the page's error handler heard of the loss.

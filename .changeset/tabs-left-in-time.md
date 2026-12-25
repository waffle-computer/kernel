---
"@waffle-os/runtime": patch
---

Tabs that share a workspace agree sooner on who has it. A tab that you leave while its runtime starts gives the workspace up, also when it is set to keep it. A tab that you look at only for a moment no longer waits in line for the workspace after you have left it. And a tab that you come back to while it is still saving keeps the workspace, where before two tabs could say for up to two seconds that they lead. Tabs that follow no longer go back to the last leader when its page was busy and answers late.

A program can still change something while its hidden tab saves for the last time before it gives the workspace up. If you come back to the tab, leave it once more or close it in that moment, that change is now saved too. Before, it could be lost. If the tab only stays hidden, the change stays in its memory, as before: it is saved when you come back, unless another tab has written to the workspace by then, and it is lost if the browser ends the tab first.

`presence.leave()` rejects with `OWNER_LOST` when its runtime could not save every file. It resolved before, and only the page's error handler heard of the loss.

---
"@waffle-os/runtime": patch
---

Tabs that share a workspace agree sooner on who has it. A tab that you leave while its runtime starts gives the workspace up, also when it is set to keep it. A tab that you look at only for a moment no longer waits in line for the workspace after you have left it. And a tab that you come back to while it is still saving keeps the workspace, where before two tabs could say for up to two seconds that they lead. Tabs that follow no longer go back to the last leader when its page was busy and answers late.

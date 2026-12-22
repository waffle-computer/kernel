---
"@waffle-os/runtime": patch
---

A tab no longer stays on `wait: "leader"` after another tab has become ready to lead the workspace. A joining page dropped what a leader said while it still looked up the lock for that leader's earlier message, so it could miss that the leader was ready, or follow a tab that had closed. It now acts on the last leader it heard.

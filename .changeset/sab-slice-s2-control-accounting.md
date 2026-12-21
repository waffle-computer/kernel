---
"@waffle-os/runtime": patch
---

Unify per-image shared control buffer settlement across main, restore, in-place, and secondary Worker launches (including `TerminalOutputReader`, `TerminalOutputBudget.order`, secondary `claim`, and per-image `EXEC_COMPLETION_BYTES` buffers reused across `exec` and child-mode `forkExec`), and track physical-Worker Part B pipe buffer accounting per stable allocation identity across pipe reuse and root retirement.

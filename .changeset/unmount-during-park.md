---
"@waffle-os/runtime": patch
---

Unmounting a workspace while a hidden page parks its storage, or while a returning page takes it back, no longer costs the runtime its other workspaces. Before, the closing workspace counted as a storage fault, so `onOwnershipLost` reported `"fault"` and the runtime's processes were lost. The unmounted workspace now leaves through its own close, its lock is always freed, and the others park or resume.

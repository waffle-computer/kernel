---
"@waffle-os/runtime": patch
---

`SupervisorOptions` now requires a process table and every hook, including all five
`ProcessRetirementOptions` hooks. Node callers that construct `ProcessSupervisor`
directly must supply the table and wire the hooks to their process owner and host
when updating the runtime.

The supervisor no longer falls back to standalone exec or signal delivery for
managed processes. Job-control signals require a process owner. A live ownerless
target returns `ENOTSUP` unless a pending `SIGKILL` takes precedence.

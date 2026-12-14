---
"@waffle-os/runtime": patch
---

The page runner now accepts only OPFS directories for workspace allocations. Pass `{ kind: "opfs-directory", name }` when reporting a workspace. The storage suite uses the `waffle-` prefix for its test directories.

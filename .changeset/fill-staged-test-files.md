---
"@waffle-os/runtime": patch
---

`root.fillPending` now writes staged bytes in both storage modes of `createTestFilesystem`. It previously returned `EIO` even when the size and SHA-256 matched.

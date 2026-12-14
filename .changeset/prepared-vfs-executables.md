---
"@waffle-os/runtime": patch
---

Pass trusted build receipts in `createRuntime({ preparedReceipts })` to run matching prepared Wasm files directly from the filesystem, including copies and links.

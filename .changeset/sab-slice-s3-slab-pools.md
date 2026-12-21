---
"@waffle-os/runtime": patch
---

Add bounded, zeroed-before-reuse `SharedArrayBuffer` slab pools backed by `BufferCharge.idle()` / `reclaim()` ledger eviction for proven-unmapped filesystem lanes and slot tables (separating recycled slot-table charges from fresh cell charges), guest-only process owner request areas (capped at 32 KiB grown body, strictly excluding command areas), and page-retired terminal output rings, each capped at 8 entries with a 30 s idle expiry timer and immediate flush on runtime disposal.

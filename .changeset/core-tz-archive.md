---
"@waffle-os/runtime": patch
---

Add the kernel-owned `core/tz/` timezone data archive split into a synchronous startup ID index with ECMA-402 ambient `Intl` resolution and O(1) directory listing plus a lazy-loaded standard-IANA (`main`, negative-DST-preserving) slim TZif v2/v3 blob payload.

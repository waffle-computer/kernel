---
"@waffle-os/runtime": patch
---

Optimize DiskFS CRC-32 with lazy slice-by-8 aligned word lookups, speed up `Sha256Hasher` with inline signed 32-bit operations and reusable padding/snapshot buffers, and use direct little-endian reads/writes in CoW B+tree 4 KiB page encoding and decoding.

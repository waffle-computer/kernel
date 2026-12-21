---
"@waffle-os/runtime": patch
---

Scale `TtyTable`, `TtyController`, `devfs`, `/proc/<pid>/fd/*`, `LaneSupervisor`, and `VfsEventNotify` past 64 PTYs and 94 VFS lanes using self-describing fixed-length `SharedArrayBuffer` tables (rejecting growable buffers), on-demand controller arrays, lazy `ByteRing` backing, and kernel-init lane-limit derivation from `eventNotify`.

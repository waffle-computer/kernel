---
"@waffle-os/runtime": patch
---

Add Linux `memfd_create` flag and seal parity (`MFD_NOEXEC_SEAL`, `MFD_EXEC`, `MFD_HUGETLB`, `F_SEAL_EXEC`, raw `/proc/<pid>/fd/N` target bytes, and `0777`/`0666` initial modes) and `RuntimeLocalListener.createMemfd` for immutable sealed read-only memfd transfer handles.

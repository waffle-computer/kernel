---
"@waffle-os/runtime": patch
---

Stop creating `/usr/share/zoneinfo` on the root volume. Time zone data is now served at that path when the volume has nothing there, so an embedder keeps full control of `/usr`.

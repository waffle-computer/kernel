---
"@waffle-os/runtime": patch
---

Under a bounded `declareSharedMemoryPlatform` declaration, the thread images of a threaded process draw on their process image's one 64 MiB control quota instead of each charging its own, so a process's ledger headroom no longer grows with its thread count. The shared guest backing's fence settles the quota once every image stopped, and a backing whose fence fails keeps it as debt. The default unbounded policy is unchanged.

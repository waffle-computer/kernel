---
"@waffle-os/runtime": patch
---

An OPFS workspace close now completes on the I/O Worker's reply. A Worker that is still closing handles is no longer reported as "OPFS I/O worker close timed out" 1.5 seconds after it started; the close fails only when the Worker stays silent for a full queue wait.

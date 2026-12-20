---
"@waffle-os/runtime": patch
---

Move per-process startup diagnostic storage out of each process directory row into a shared 16-slot tagged tail pool, shrinking default 1,024-capacity process directories from 9.18 MiB to 1.30 MiB while adding dead-producer pending diagnostic settlement and pre-reuse slot reclamation.

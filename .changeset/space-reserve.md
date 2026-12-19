---
"@waffle-os/runtime": patch
---

Deleting saved files on a full site frees their space, also while other writes wait to be saved, and also after the volume was closed or a tab crashed in between. Each OPFS volume holds back up to 16 MiB of the site's quota for the commits that free space, so new writes reach the limit that much earlier.

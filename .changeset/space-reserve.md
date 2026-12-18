---
"@waffle-os/runtime": patch
---

Deleting a saved file on a full site frees its space, also while other writes wait to be saved. Each OPFS volume holds back up to 16 MiB of the site's quota for the commit that has to land first.

---
"@waffle-os/runtime": patch
---

When the site's disk has failed, `fsync` in a hidden page fails with `EIO` at once. It waited until somebody looked at the page again.

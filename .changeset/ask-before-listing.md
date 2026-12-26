---
"@waffle-os/runtime": patch
---

A page that starts while the site's data is being cleared no longer costs a new tab its files. In some versions of Chromium (159 is one), listing the site's folder from before the clear could delete what a new tab had saved, without any error, or make the browser refuse the site's files to every tab until it was started again. The start and `eraseCorrupt()` now look once more whether the site was cleared, right before they list that folder and right before they ask for the volume's file. When they find a clear, they end with `OWNER_LOST`.

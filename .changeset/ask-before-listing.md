---
"@waffle-os/runtime": patch
---

A page that starts while the site's data is being cleared now costs a new tab its files less often. In some versions of Chromium (159 is one), listing the site's folder from before the clear could delete what a new tab had saved, without any error, or make the browser refuse the site's files to every tab until it was started again. The start and `eraseCorrupt()` now look once more whether the site was cleared, right before they list that folder and right before they ask for the volume's file. When they find a clear, they end with `OWNER_LOST`.

It can still happen when the clear comes between such a look and the next file call, or right before `eraseCorrupt()` removes a damaged file. Chromium 161 no longer has this fault.

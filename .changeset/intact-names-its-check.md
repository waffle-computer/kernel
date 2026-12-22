---
"@waffle-os/runtime": patch
---

A tab opened right after the site's data was cleared no longer ends with a request to reload that it does not need. It could hear the old leading tab confirm its storage from before the clear, and took itself for a tab from before the clear when that storage turned out to be gone. A tab now counts such a confirmation only for a check that began after it first heard from that leader. The presence protocol revision goes up with this, so a tab that follows one still running an earlier version reports `wait: "other-version"`.

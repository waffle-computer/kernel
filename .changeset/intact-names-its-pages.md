---
"@waffle-os/runtime": patch
---

A tab opened right after the site's data was cleared no longer ends with a request to reload that it does not need. It could hear the old leading tab confirm its storage from before the clear, and took itself for a tab from before the clear when that storage turned out to be gone. A leader now names the tabs it had heard before it looked at its storage, and only those end. The presence protocol revision goes up with this, so a tab that follows one still running an earlier version reports `wait: "other-version"`.

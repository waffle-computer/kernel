---
"@waffle-os/runtime": patch
---

A tab opened right after the site's data was cleared asks for a reload it does not need less often. It could hear the old leading tab confirm its storage from before the clear, and took itself for a tab from before the clear when that storage turned out to be gone. A tab that has not launched a runtime now counts such a confirmation only for a check that began after it first heard from that leader. A needless request remains possible when messages from before the clear arrive late. The presence protocol revision goes up with this, so a tab that follows one still running an earlier version reports `wait: "other-version"`.

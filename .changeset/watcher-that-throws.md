---
"@waffle-os/runtime": patch
---

A callback of `filesystem.watch` that throws no longer ends all watching in the page. The page's `error` event gets what it threw, and every other callback still hears of the change.

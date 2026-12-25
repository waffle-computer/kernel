---
"@waffle-os/runtime": patch
---

A copy of a program in a saved workspace still runs, and forks, after the site has moved to a newer build of that program. The page remembers which programs it has vouched for. When a copy is for another version of the runtime, `onError` now says that it has to be installed again.

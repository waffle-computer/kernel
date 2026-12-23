---
"@waffle-os/runtime": patch
---

Fetch the Wayland SDK's `wayland`, `wayland-protocols` and `weston` sources from the `wayland-mirror` repositories on GitHub. The pinned commits and digests are unchanged. GitLab did not always serve the pinned bytes, so a build without cached archives could fail.

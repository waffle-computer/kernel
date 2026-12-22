---
"@waffle-os/runtime": patch
---

Clearing the site's data while a page makes or imports a workspace no longer leaves the workspace's files behind. The `create` or `import` still fails with `ENOENT`, and now removes the directory it made after the clear. Before, no list showed that directory and nothing removed it until the next clear.

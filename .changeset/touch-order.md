---
"@waffle-os/runtime": patch
---

On Linux directories mounted in Node or Bun, `touch` now uses the filesystem clock for existing files as well as new ones. This keeps timestamp rounding from making `make` run a rule twice or skip a rebuild.

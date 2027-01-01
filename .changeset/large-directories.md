---
"@waffle-os/runtime": patch
---

A directory on the root volume can hold more files than fit in memory at once. Programs can install, list and use packages such as `@mui/icons-material` with over 43,000 files in one directory. This works with and without persistent storage. Memory mounts retain their own file and name limits.

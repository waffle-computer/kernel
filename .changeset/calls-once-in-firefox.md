---
"@waffle-os/runtime": patch
---

Firefox no longer loses or repeats bytes between a page and its programs. When Firefox collected garbage in the middle of a call into the kernel, it could make that call twice. Up to 8 KB of what a program wrote could be missing in the page, up to 8 KB of what the page sent could reach the program twice, and a page's write to a file could fail with `EIO` after it had worked. This came with 0.0.213. Chrome, Edge and Safari never did it.

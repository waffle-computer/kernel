---
"@waffle-os/runtime": patch
---

When a page can never prove that a stopped OPFS I/O Worker is gone, for example after Safari suspended it, calls that find too few OPFS handles still fail with `EMFILE`, but the message now names that Worker and asks for a reload of the page. It used to say only that the handle limit was exceeded. The page also stops checking on such a catalog Worker four times a second.

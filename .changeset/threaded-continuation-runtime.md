---
"@waffle-os/runtime": patch
---

Enable continuation fork from a threaded command's main thread or a pthread. The child resumes only the caller and can exec or exit. Pin Waffle libc 0.4.22.

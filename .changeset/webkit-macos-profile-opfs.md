---
"@waffle-os/runtime": patch
---

On macOS, the page and storage test runners now keep WebKit's OPFS inside each test's own profile. Fresh profiles on one origin no longer see each other's files, and runs no longer leave storage in `~/Library/WebKit/org.webkit.Playwright`.

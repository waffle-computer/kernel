---
"@waffle-os/runtime": patch
---

A script of the runtime that fails to download once no longer breaks the page until it is reloaded. A `fork` whose page code did not load now fails with `EIO` instead of waiting forever, `onError` receives the import error, and the next `fork` loads the file again. The display, the network, FIFOs, threads and the other parts that load on first use also load again after a failure. The code that saves and releases persistent storage when the page is hidden is now part of the runtime instead of a separate download, so storage can no longer open without it.

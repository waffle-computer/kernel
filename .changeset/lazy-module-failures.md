---
"@waffle-os/runtime": patch
---

A script of the runtime that fails to download once no longer breaks the page until it is reloaded. A `fork` whose page code did not load now fails with `EIO` instead of waiting forever, `onError` receives the import error, and the next `fork` loads the file again. The display, the network, FIFOs, threads and the other parts that load on first use also load again after a failure. Persistent storage no longer opens without the code that saves and releases it when the page is hidden: `filesystem.ready()` rejects with the import error instead.

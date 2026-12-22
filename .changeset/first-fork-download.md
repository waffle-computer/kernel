---
"@waffle-os/runtime": patch
---

A page now hears why the first `fork` could not download `wafflify.wasm`. The new `createRuntime({ onError })` option receives a `RuntimeFileError` with the file's `url`, HTTP `status`, original error and a `reason`, so the page can offer a reload for an outdated file and a retry for a dropped connection. The runtime sends the request once more after a network error or a 5xx response. If the file still does not load, `fork` fails with `EIO` instead of `EAGAIN`.

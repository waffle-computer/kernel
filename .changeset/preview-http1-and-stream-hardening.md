---
"@waffle-os/runtime": patch
---

Validate HTTP/1.1 request and upgrade serialization fields per RFC 9110/9112, reject control characters in response status text, treat `205 Reset Content` as bodyless across parsing and loopback fetch, add `PreviewRequestOptions.host` (exported from `@waffle-os/runtime/adapter/net`), and harden root preview host relays with `server.request` non-draining teardown, cancellable upload body reads, `headTimeoutMs`, guarded `Response` construction, and resilient exchange post/close handling.

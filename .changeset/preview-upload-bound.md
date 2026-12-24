---
"@waffle-os/runtime": patch
---

What a previewed server has not read is bounded. The relay answers each data message of a socket with a `pull` when the server has room for it, so a host must accept that message and should wait for it before it sends much more. With 1 MiB waiting, the next write ends the connection. `PreviewServer.connect` gets a `signal`, and closing a relay drops everything that still waits.

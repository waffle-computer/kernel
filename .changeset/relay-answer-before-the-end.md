---
"@waffle-os/relay": patch
---

A program gets everything that arrived before its relayed connection ended. A target that answers and then resets its connection, such as a server that refuses a large upload, no longer takes its answer with it, on WebSocket and on WebTransport. A program that reads late gets the remaining bytes, then end of file or `ECONNRESET`. Update the server and the client together.

---
"@waffle-os/relay": patch
---

A program gets everything that arrived before its relayed connection ended. A target that answers and then resets its connection, such as a server that refuses a large upload, no longer takes its answer with it, on WebSocket and on WebTransport. A program that reads late gets the remaining bytes, then end of file or `ECONNRESET`. An answer longer than the client's window needs a program that reads while it writes: a write after the refusal gets no credit, and five seconds without reading end the connection behind the first window. Update the server and the client together.

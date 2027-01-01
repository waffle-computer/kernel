---
"@waffle-os/relay": patch
---

In a browser the relay client lets go of its WebSocket when it gets a message it cannot accept. It used to close with code 1008, which a browser refuses from a page, so the socket stayed open. After a wrong answer to a TCP open, `connect` held on until its deadline and the connector's `close()` did not settle. On an open TCP stream, reads and writes did not fail. On UDP the connector's `close()` did not settle either, also after an `onDatagram` handler threw. The client now closes with 4003. This also holds for a handler that throws a `RelayConnectError`, which used to close with 1000. If a socket adapter's `close` or `terminate` throws, the client takes that for the end of the socket.

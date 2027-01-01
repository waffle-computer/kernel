---
"@waffle-os/relay": patch
---

In a browser the relay client lets go of its WebSocket when it gets a message it cannot accept. It used to close with code 1008, which a browser refuses from a page. So the socket stayed open, `connect` held on until its deadline, and the connector's `close()` did not settle. The same happened when an `onDatagram` handler threw. The client now closes with 4003. A socket adapter whose `close` throws no longer holds anything up either.

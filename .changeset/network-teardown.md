---
"@waffle-os/runtime": patch
---

Check two more inputs from programs, and finish closing network sockets when a callback throws.

- **Input from programs.** A program can no longer free the window of a `fetch` body by acknowledging more bytes than it was sent, or hand the page's preview connection something that isn't bytes. Bytes made in another realm are now accepted. The window is a threshold: a body can run past it by up to one record.
- **Closing.** Closing or disposing a socket from inside a listener's accept no longer leaves the connection half open. One callback that throws no longer stops the rest of a close: a listener still reports that it stopped, and its path is still unbound. Closing a socket that was never given all of its bytes resets the peer. Closing a Unix listener no longer ends the connections of a listener that takes its id meanwhile.
- **Connecting.** A connect that fails because the listener threw leaves nothing behind on its socket. An error thrown by a listener's own observer is reported to the page from a microtask, and the connection it was told about stays open. Until a listener has taken a socket's connection, connecting that socket again gets `EALREADY`, and binding it or making it listen gets `EINVAL`.
- **Reading.** A reader gets every byte that was accepted before it hears of the end, the close or a reset, also when its own callback writes, closes or throws. A shutdown before a reset is still delivered as an end.
- **Datagrams.** Sending a datagram whose buffer was transferred away throws a `TypeError`. It used to arrive empty.

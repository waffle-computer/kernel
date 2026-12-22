---
"@waffle-os/runtime": patch
---

A guest can no longer push a `fetch` body past its window by acknowledging bytes it was never sent, or hand the page's preview connection something that isn't bytes. Bytes made in another realm are now accepted. Closing or disposing a socket from inside a listener's accept no longer leaves the connection half open, and one callback that throws no longer stops the rest of a close: a listener still reports that it stopped, and its path is still unbound. An error thrown by a listener's own observer is reported to the page, and the connection it was told about stays open. Closing a Unix listener no longer ends the connections of a listener that takes its id meanwhile, and a socket that connects again from inside its own connect gets `EALREADY`. A datagram whose buffer was transferred away is refused instead of arriving empty.

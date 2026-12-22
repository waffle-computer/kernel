---
"@waffle-os/runtime": patch
---

A guest can no longer push a `fetch` body past its window by acknowledging bytes it was never sent, or hand the page's preview connection something that isn't bytes. Closing or disposing a socket from inside a listener's accept no longer leaves the connection half open, and one callback that throws no longer stops the rest of a close: a listener still reports that it stopped, its path is still unbound, and a connection whose arrival failed leaves the backlog. A datagram whose buffer was transferred away is refused instead of arriving empty.

---
"@waffle-os/runtime": patch
---

Report a closed pipe correctly while another process opens or closes an end. A nonblocking write to a pipe with no readers could return `EAGAIN` instead of `EPIPE` when another writer closed at the same moment, a read at end of file could return `EAGAIN` when another reader opened, and `poll` could miss the hangup. A read could also report end of file before the last byte, when the last writer wrote and closed just as a second reader opened. A pipe read by several processes now reports `POLLHUP` together with `POLLIN` while bytes remain after the last writer closed, as a pipe with one reader already did.

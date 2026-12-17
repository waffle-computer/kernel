---
"@waffle-os/runtime": patch
---

`ppoll` and `epoll_pwait` with a temporary signal mask now return what is already ready before they look at pending signals, as Linux does. Before, a pending signal that the mask lets in ran its handler and the call returned `EINTR`, even when a descriptor was ready. Now the call returns the ready events and the signal stays pending. A pending signal still wins over the timeout, and calls without a mask are unchanged.

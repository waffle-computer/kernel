---
"@waffle-os/runtime": patch
---

Guests can now wait under a temporary signal mask with the new `runtime_proc.ppoll(in, out, nsubscriptions, nevents, sigmask)` import, which runs `poll_oneoff`'s subscriptions the way Linux's `ppoll` does: the mask holds for the whole wait, a signal it lets in runs its handler and ends the wait with `EINTR`, and the caller's mask comes back when the call returns, also after a host failure that has an errno. A signal that arrived while blocked, before the wait began, ends the wait too, so the "block the signal, check state, wait with the old mask" pattern behind `pselect` loses no wakeup. It works on the main thread and on secondary threads; a null mask waits exactly like `poll_oneoff`.

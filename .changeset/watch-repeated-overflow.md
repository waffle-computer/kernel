---
"@waffle-os/runtime": patch
---

A filesystem watch that overflows again after its reader took the last overflow notice now reports the new overflow. Before, when no ordinary change arrived in between, the second notice was dropped, so the reader could treat a stale view as complete. Overflows that arrive while a notice is still unread share that one notice, as before.

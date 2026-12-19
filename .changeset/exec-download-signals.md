---
"@waffle-os/runtime": patch
---

Ctrl-C now works while `exec` waits for a program that is still downloading. Before, `exec` ignored every signal the program handles until the download ended, which could take up to 50 seconds. A handler now runs at once and the wait goes on, with the same download. `exec` fails with `EINTR` only when a handler without `SA_RESTART` took `SIGINT`, `SIGTERM`, `SIGHUP` or `SIGQUIT`. `exec_access` follows the same rule, so it no longer fails because a background job ended. A process can now also be stopped and continued during the download.

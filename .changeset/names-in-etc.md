---
"@waffle-os/runtime": patch
---

Programs on the new kernel find `/etc/hosts`, `/etc/resolv.conf` and `/etc/services`, so `localhost` and the names of common services work. They are ordinary files now: a start adds what is missing, and a file that is there already stays.

The Worker for a program that runs JavaScript of its own is part of the package. `workers.runner` names where the app serves it, and `/runner.js` is the default.

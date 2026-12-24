---
"@waffle-os/runtime": patch
---

A command never reads the input of the next one or closes its pipe. A page can transfer an empty output of a command; before, every later command that printed something then failed, until the page was loaded again.

When more commands start at once than there is room for, as many run as fit, and the others end with `EAGAIN`. `ENOMEM` says that the arguments and the environment would never fit, or that the browser has no memory left.

A command that writes or reads without a pause leaves the page its turns, also when `onChunk` transfers its chunks. After the first failure no output callback of that command is called again.

An input stream that isn't read to its end is cancelled once, as soon as nobody can read from it any more, also when the program never began. When `stdin` bytes or a chunk of a stream are transferred or shrunk before the program has all of them, the command fails with a `TypeError`. Before, the program got less and the command succeeded.

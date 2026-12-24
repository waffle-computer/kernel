---
"@waffle-os/runtime": patch
---

A command never reads the input of the next one or closes its pipe. When more commands start at once than there is room for, as many run as fit. A command that writes or reads without a pause leaves the page its turns, also when `onChunk` transfers its chunks. An input stream that isn't read to its end is cancelled once, also when the program never began. After the first failure no output callback of that command is called again.

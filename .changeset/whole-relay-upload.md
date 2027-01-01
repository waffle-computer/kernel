---
"@waffle-os/relay": patch
---

A target takes an upload whole or hears a reset. When a program writes, closes and ends, the relay now delivers everything to a target that reads slowly, also after the program is gone. An upload that breaks off, because of an abort, a lost page, the idle limit or a relay that stops, ends with a TCP reset. Before, the target got a part of it and an ordinary end, and took the part for the whole. Update the server and the client together.

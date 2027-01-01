---
"@waffle-os/runtime": patch
---

A program whose upload another computer refuses gets the answer. The runtime used to end the whole connection as soon as a write to the other computer failed, so the page that a web server sends with a 413 was lost. Now the program reads the answer first. If the connection breaks after the answer, the program hears of the reset then, and if the answer ends well, it reads the end and its later writes fail with `EPIPE`. After the refusal the connection lasts only while something moves: when for ten seconds no bytes come and the program makes no room for those that wait, it is reset, and the part of the answer that isn't in the program's socket yet is lost.

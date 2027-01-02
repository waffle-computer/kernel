---
"@waffle-os/runtime": patch
---

A program whose upload another computer refuses gets the answer. The runtime used to end the whole connection as soon as a write to the other computer failed, so the page that a web server sends with a 413 was lost. Now the program can read the answer. If the connection breaks behind it, one `ECONNRESET` is pending, which a write, a read behind the last byte or `SO_ERROR` takes. If the answer ends well, the program reads the end. A write right after that can still succeed and is dropped. Once Waffle has closed its side of the socket, writes fail with `EPIPE`. When for ten seconds after the refusal no bytes come and the program makes no room for the next piece, the connection is reset. The program keeps what is in its socket then, and the rest of the answer is lost. A piece of up to 4,096 bytes needs room for all of it.

---
"@waffle-os/runtime": patch
---

Follow links that are longer than 4,096 bytes together, as Linux does. `path_open`, `path_filestat_get` and the other calls that follow a final link returned `ENAMETOOLONG` for them, though a path probe found the file. The limits stay 4,096 bytes for one path or link and 40 links for one lookup. A chain of links now also costs the same few requests to the filesystem Worker however many links it has.

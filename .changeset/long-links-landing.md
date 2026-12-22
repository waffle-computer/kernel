---
"@waffle-os/runtime": patch
---

Follow links that are longer than 4,096 bytes together, as Linux does. `path_open`, `path_filestat_get` and the other calls that follow a final link returned `ENAMETOOLONG` for them, though a path probe found the file. The limits stay 4,096 bytes for one path or link and 40 links for one lookup. Lookups through links are also faster: a chain costs three requests to the filesystem Worker however many links it has. Looking it up again costs none if nothing changed, except on mounts whose answers are never cached and for places too deep for one path. A file from `registerLazyPaths` is now asked for by every name its path goes by through links, first by the one open and stat used before, and a path probe fetches it too.

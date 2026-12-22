---
"@waffle-os/runtime": patch
---

Load a file from `registerLazyPaths` when `exec`, a spawn, `path_access`, `path_statfs` or a path-only open reaches it through a link. The loader was asked only for the name of the link, so a program behind a link such as `/usr/bin/node -> /opt/node/bin/node` was reported missing, though `path_open` and `path_filestat_get` loaded it. A lookup now stops at the first load that fails, so a failed download is not tried again by each name the path goes by. `ENOENT` from the loader means it has nothing for that name, and no longer hides a failure for a later one.

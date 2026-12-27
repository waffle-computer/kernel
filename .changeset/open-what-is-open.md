---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, a name in `/proc/PID/fd`, `/dev/fd` or `/dev/stdin` works as on Linux also when what is open there has no file:

- To open a pipe or a terminal that way makes a new open file with flags of its own, for the end that is asked for. Before it was the same open file again, whatever the flags said. A socket says `ENXIO`, and an `eventfd` or a timer `EACCES`.
- To open one end of a pipe for reading and writing says `EACCES`. Linux allows that.
- `inotify_add_watch` takes every name in `/proc`, and not only from root. As before it tells nothing of what changes there.
- `chmod` of a terminal works by the name of a descriptor as it does by the descriptor. Of a pipe it says `EPERM`, as before.

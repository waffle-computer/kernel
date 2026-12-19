// How many bytes a pipe holds, for the fixtures that fill one. Needs _GNU_SOURCE on Linux.
#ifndef WAFFLE_PIPE_BYTES_H
#define WAFFLE_PIPE_BYTES_H

#include <fcntl.h>

enum { PIPE_BYTES = 65536 };

// Waffle's pipes hold PIPE_BYTES. Linux's do too, until its user has many of them open: then new
// ones hold 8 KiB, and only a privileged process can enlarge them.
static int pipe_bytes(int fd) {
#ifdef __wasi__
  (void)fd;
  return PIPE_BYTES;
#else
  return fcntl(fd, F_GETPIPE_SZ);
#endif
}

#endif

// How many bytes a pipe holds, for the fixtures that fill one. Needs _GNU_SOURCE on Linux.
#ifndef WAFFLE_PIPE_BYTES_H
#define WAFFLE_PIPE_BYTES_H

#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>

enum { PIPE_BYTES = 65536 };

// The unread-byte display also queries terminals, where Linux returns an error.
static int pipe_bytes(int fd) {
#ifdef __wasi__
  (void)fd;
  return PIPE_BYTES;
#else
  return fcntl(fd, F_GETPIPE_SZ);
#endif
}

// The writable tests need room for two 4 KiB writes. All three fixtures use fixed buffers.
static int checked_pipe_bytes(int fd) {
  int capacity = pipe_bytes(fd);
#ifndef __wasi__
  if (capacity < 0) {
    perror("F_GETPIPE_SZ");
    exit(1);
  }
  if (capacity < 8192 || capacity > PIPE_BYTES) {
    fprintf(stderr, "unsupported pipe capacity: %d bytes\n", capacity);
    exit(1);
  }
#endif
  return capacity;
}

#endif

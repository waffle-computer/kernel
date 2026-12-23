/* An older program, whole. The headers are here for the build, which looks for them in this file only. */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <sys/un.h>
#include <unistd.h>
/* It then calls `write` where it would ask the kernel past the C library, with an import that not every kernel has. */
#undef __wasi__
#include "../../fixtures/libc-socket-poll.c"

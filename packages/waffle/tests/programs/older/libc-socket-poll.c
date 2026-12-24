/* An older program, whole. The headers are here for the build, which looks for them in this file only. */
#define _GNU_SOURCE
#include <signal.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <poll.h>
#include <stdio.h>
#include <errno.h>
#include <stdlib.h>
#include <fcntl.h>
#include <string.h>
#include <sys/un.h>
#include <stddef.h>
#include <sys/uio.h>
#include <sys/socket.h>
#include <netinet/in.h>
/* It then calls `write` where it would ask the kernel past the C library, with an import that not every kernel has. */
#undef __wasi__
#include "../../fixtures/libc-socket-poll.c"

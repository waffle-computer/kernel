/* An older program, whole. The headers are here for the build, which looks for them in this file only. */
#define _GNU_SOURCE
#include <signal.h>
#include <sys/mman.h>
#include "../../fixtures/libc-sockets.c"

/* Its own build puts these between the program and the C library, to see that no signal leaks memory. Here they only count. */
void *__real_malloc(size_t count) { return malloc(count); }
void __real_free(void *place) { free(place); }

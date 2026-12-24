/* An older program, whole. The headers are here for the build, which looks for them in this file only. */
#define _GNU_SOURCE
#include <signal.h>
#include <stdio.h>
#ifdef __wasi__
#include "../../fixtures/libc-udp.c"
#else
/* It knows our C library's numbers for flags, and looks at the size of its own memory. */
int main(void) { puts("libc-udp: only for our C library"); }
#endif

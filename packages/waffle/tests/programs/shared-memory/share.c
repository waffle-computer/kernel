/* `<pthread.h>` is here only so that the program gets a memory that others can map, and `fork(` because the runner looks for it. */
#define _GNU_SOURCE
#include <pthread.h>
#include <signal.h>
#include <sys/mman.h>
#define SELF "/tests/shared-memory/share"
#define WITH_THREADS

#include "share.h"

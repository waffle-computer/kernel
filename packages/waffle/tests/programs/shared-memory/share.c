/* The runner looks for `fork(` in this file. */
#define _GNU_SOURCE
#define WAFFLE_SHARED_MAPPINGS
#include <signal.h>
#include <sys/mman.h>
#define SELF "/tests/shared-memory/share"
#define WITH_THREADS

#include "share.h"

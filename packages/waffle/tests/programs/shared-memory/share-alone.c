/* This program maps shared files without starting a thread. The runner looks for `fork(`. */
#define _GNU_SOURCE
#define WAFFLE_SHARED_MAPPINGS
#include <signal.h>
#include <sys/mman.h>
#define SELF "/tests/shared-memory/share-alone"

#include "share.h"

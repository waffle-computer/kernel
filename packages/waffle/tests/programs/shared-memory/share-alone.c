/* A program without threads has a memory that nobody else can map, and shares all the same. The runner looks for `fork(`. */
#define _GNU_SOURCE
#include <signal.h>
#include <sys/mman.h>
#define SELF "/tests/shared-memory/share-alone"

#include "share.h"

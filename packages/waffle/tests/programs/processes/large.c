/* The old program with a memory of 1 GiB that may have 3.75. It has threads, and uses addresses above 2 GiB in many calls. */
#include <pthread.h>
#include "../../fixtures/large-memory.c"

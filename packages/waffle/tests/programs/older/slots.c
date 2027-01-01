/* An older program, whole. The headers are here for the build, which looks for them in this file only. */
#define _GNU_SOURCE
#include <pthread.h>
#include <semaphore.h>
#include <setjmp.h>
#include <signal.h>
/* As many as the kernel lets a process have beside its first one. */
#define WAFFLE_MAX_PROCESS_THREADS 128
#include "../../pthread-conformance/slots.c"

#define _GNU_SOURCE
#define WAFFLE_SHARED_MAPPINGS
#include <pthread.h>
#include <sys/mman.h>
#include "mapped.h"

static void *in_thread(void *mapping) {
  pthread_t thread;
  MUST(pthread_create(&thread, NULL, update, mapping) == 0);
  MUST(pthread_join(thread, NULL) == 0);
  return NULL;
}

int main(void) {
  return exercise(in_thread);
}

/* Both threads have the file mapped. Each one publishes a change before the other reads it. */
#define _GNU_SOURCE
#define WAFFLE_SHARED_MAPPINGS
#include <pthread.h>
#include <sys/mman.h>
#include "pieces.h"

enum { THREADS = 2, ROUNDS = 4 };
static int file;
static pthread_barrier_t together;

static void *exchange(void *arg) {
  long me = (long)arg;
  for (int round = 0; round < ROUNDS; round++) {
    char *view = SHARED(file, 1);
    pthread_barrier_wait(&together);
    for (int writer = 0; writer < THREADS; writer++) {
      char value = (char)('a' + round * THREADS + writer);
      if (writer == me) view[writer] = value;
      MUST(msync(view, PIECE(1), MS_SYNC) == 0);
      pthread_barrier_wait(&together);
      char byte;
      MUST(pread(file, &byte, 1, writer) == 1 && byte == value);
      MUST(view[writer] == value);
      pthread_barrier_wait(&together);
    }
    MUST(munmap(view, PIECE(1)) == 0);
  }
  return arg;
}

int main(void) {
  file = memory_file(1);
  MUST(pthread_barrier_init(&together, NULL, THREADS) == 0);
  pthread_t other;
  MUST(pthread_create(&other, NULL, exchange, (void *)1) == 0);
  exchange(NULL);
  MUST(pthread_join(other, NULL) == 0);
  MUST(pthread_barrier_destroy(&together) == 0);
  puts(bytes_at(file, 0, THREADS));
  MUST(close(file) == 0);
}

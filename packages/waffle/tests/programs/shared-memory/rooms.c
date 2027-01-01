/* More threads bring their stores to a file at once than the store notes have rooms for. On Linux no thread needs a room, and the rest is the same. */
#define _GNU_SOURCE
#define WAFFLE_SHARED_MAPPINGS
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <sys/mman.h>
#include <sys/wait.h>

#include "pieces.h"

#define THREADS 8
#define ROUNDS 40
#define BOTH (PROT_READ | PROT_WRITE)
#ifdef __wasm__
/* The notes lie at 1 MiB, see docs/guides/shared-memory-files.md. In the second long of them is a bit for each of the 33 rooms. */
#define ROOMS ((_Atomic uint64_t *)((1 << 20) + sizeof(uint64_t)))
#define ALL_TAKEN ((UINT64_C(1) << 33) - 1)
static void take_reserved(void) { atomic_fetch_or(ROOMS, ALL_TAKEN); }
static size_t memory_pages(void) { return __builtin_wasm_memory_size(0); }
#else
static void take_reserved(void) {}
static size_t memory_pages(void) { return 0; }
#endif

static pthread_barrier_t all_there;
static int file;
static char *shared;

/* Half of them map the file themselves. The others store where the first thread has mapped it, and exchange with their next call. */
static void *stores(void *with) {
  long number = (long)with;
  char *view = number % 2 ? shared : SHARED(file, 1);
  view[number] = (char)('a' + number);
  char other[2];
  MUST(pread(file, other, 1, number) == 1);
  /* Nobody leaves before all of them have a room. */
  pthread_barrier_wait(&all_there);
  if (view != shared) MUST(munmap(view, PIECE(1)) == 0);
  return (void *)(long)(other[0] == 'a' + number);
}
static void round_of_threads(void) {
  pthread_t threads[THREADS];
  take_reserved();
  memset(shared, 0, THREADS);
  for (long i = 0; i < THREADS; i++) MUST(pthread_create(&threads[i], NULL, stores, (void *)i) == 0);
  for (int i = 0; i < THREADS; i++) {
    void *has_stored;
    MUST(pthread_join(threads[i], &has_stored) == 0);
    MUST(has_stored != NULL);
  }
  MUST(strcmp(bytes_at(file, 0, THREADS), "abcdefgh") == 0);
}
/* Whether the memory stays as it is once it has the rooms. A thread can miss one that is given back meanwhile, so there may be a few more. */
static const char *rounds(void) {
  round_of_threads();
  size_t pages = memory_pages();
  for (int i = 0; i < ROUNDS; i++) round_of_threads();
  return memory_pages() - pages <= THREADS ? "yes" : "no";
}
int main(void) {
  MUST(pthread_barrier_init(&all_there, NULL, THREADS) == 0);
  file = memory_file(1);
  shared = SHARED(file, 1);
  printf("the rooms are used again: %s\n", rounds());
  fflush(stdout);
  pid_t child = fork();
  MUST(child >= 0);
  if (child == 0) {
    printf("and in a copy: %s\n", rounds());
    fflush(stdout);
    _exit(0);
  }
  int status;
  MUST(waitpid(child, &status, 0) == child && status == 0);
  printf("and afterwards: %s\n", rounds());
  return 0;
}

/* A child that begins in a function gets a copy of a memory that has a file mapped. */
#define _GNU_SOURCE
#define WAFFLE_SHARED_MAPPINGS
#include <pthread.h>
#include <stdatomic.h>
#include <sys/mman.h>
#include <sys/wait.h>

#include "pieces.h"
#include "../kernel-fork-call.h"

enum { BY_PARENT, BY_CHILD, BY_THREAD };
static int file;
static char *shared;
static int own = 1;
static atomic_int thread_stores, is_over;

static int in_function(void *unused) {
  (void)unused;
  own++;
  printf("the child finds %s, and %d of its own\n", shared[BY_PARENT] == 'p' ? "what its parent stored last" : "less", own);
  shared[BY_CHILD] = 'c';
  return fflush(stdout);
}
/* Nothing is between the store and the call that copies the memory. Any other call would bring the store to the file first. */
static pid_t stores_and_forks(void) {
#ifdef __wasm__
  struct child_call call = {in_function, NULL};
  struct start_args record = {stack_now(), __builtin_wasm_tls_base(), in_child, &call};
  proc_signal(0, ENTER_CRITICAL);
  shared[BY_PARENT] = 'p';
  int child = proc_fork_call(&record);
  proc_signal(0, LEAVE_CRITICAL);
  return child;
#else
  shared[BY_PARENT] = 'p';
  return fork_call(in_function, NULL);
#endif
}
static void one(void) {
  memset(shared, 0, BY_THREAD);
  MUST(msync(shared, PIECE(1), MS_SYNC) == 0);
  fflush(stdout);
  pid_t child = stores_and_forks();
  MUST(child > 0);
  int status;
  MUST(waitpid(child, &status, 0) == child && status == 0);
  printf("the parent finds %s, and %d of its own\n", shared[BY_CHILD] == 'c' ? "what the child stored" : "less", own);
}
static void *stores(void *unused) {
  for (; !is_over; thread_stores++) {
    shared[BY_THREAD]++;
    MUST(pread(file, &(char){0}, 1, BY_THREAD) == 1);
  }
  return unused;
}
int main(void) {
  file = memory_file(1);
  shared = SHARED(file, 1);
  one();
  pthread_t thread;
  MUST(pthread_create(&thread, NULL, stores, NULL) == 0);
  while (thread_stores == 0) usleep(1000);
  one();
  int seen = thread_stores;
  while (thread_stores == seen) usleep(1000);
  is_over = 1;
  MUST(pthread_join(thread, NULL) == 0);
  puts("and the thread beside it goes on");
  return 0;
}

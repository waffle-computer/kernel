/* A child that the C library starts in a function, beside another thread, with one file mapped as shared and one as private. */
#define _GNU_SOURCE
#define WAFFLE_SHARED_MAPPINGS
#include <pthread.h>
#include <semaphore.h>
#include <sys/mman.h>
#include <sys/wait.h>

#include "pieces.h"
#ifdef __wasm__
#include <wasi/waffle_fork_call.h>
#else
#include "../kernel-fork-call.h"
#define __waffle_fork_call fork_call
#endif

#define FIRST "first"
struct both {
  char *shared, *own;
};
static sem_t is_there, is_over;

static void *stays(void *unused) {
  MUST(sem_post(&is_there) == 0);
  MUST(sem_wait(&is_over) == 0);
  return unused;
}
static int in_function(void *given) {
  struct both *maps = given;
  printf("the child finds: %s, %s\n", maps->shared, maps->own);
  strcpy(maps->shared, "child");
  strcpy(maps->own, "child");
  return fflush(stdout);
}
static int file_with_text(void) {
  int file = memory_file(1);
  MUST(pwrite(file, FIRST, strlen(FIRST), 0) == (ssize_t)strlen(FIRST));
  return file;
}
int main(void) {
  int shared_file = file_with_text(), own_file = file_with_text();
  struct both maps = {
      .shared = SHARED(shared_file, 1),
      .own = MAP(PIECE(1), PROT_READ | PROT_WRITE, MAP_PRIVATE, own_file, 0),
  };
  pthread_t thread;
  MUST(sem_init(&is_there, 0, 0) == 0 && sem_init(&is_over, 0, 0) == 0);
  MUST(pthread_create(&thread, NULL, stays, NULL) == 0);
  MUST(sem_wait(&is_there) == 0);
  printf("at first: %s, %s\n", maps.shared, maps.own);
  fflush(stdout);
  strcpy(maps.shared, "parent");
  strcpy(maps.own, "parent");
  pid_t child = __waffle_fork_call(in_function, &maps);
  MUST(child > 0);
  int status;
  MUST(waitpid(child, &status, 0) == child && status == 0);
  printf("the parent finds: %s, %s\n", maps.shared, maps.own);
  printf("in the files: %s, %s\n", bytes_at(shared_file, 0, strlen(FIRST)), bytes_at(own_file, 0, strlen(FIRST)));
  MUST(sem_post(&is_over) == 0);
  MUST(pthread_join(thread, NULL) == 0);
  return 0;
}

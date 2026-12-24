/* A thread that isn't the first one ends the whole process: with a trap, and with `_exit`. */
#include "common.h"
#include <pthread.h>
#include <signal.h>

enum { TIMES = 20, STATUS = 7 };
static int file, begins[2];

static void *traps(void *arg) { __builtin_trap(); }
static void *exits(void *arg) { _exit(STATUS); }
static void *sleeps_long(void *arg) {
  for (;;) rest(PATIENCE_MS);
}
static void *exits_later(void *arg) {
  hear(begins[0]);
  _exit(STATUS);
}
static int status_of(void (*work)(void)) {
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    work();
    _exit(0);
  }
  int status = 0;
  must(waitpid(child, &status, 0), "waitpid");
  return status;
}
static void trap_here(void) { traps(NULL); }
static void trap_there(void) {
  start(sleeps_long, NULL);
  pthread_join(start(traps, NULL), NULL);
}
static void exit_at_once(void) {
  start(exits, NULL);
  sleeps_long(NULL);
}
static struct flock whole(short type) { return (struct flock){.l_type = type, .l_whence = SEEK_SET}; }
/* The first thread holds a mutex and waits for it again, and the process has a lock on a file. */
static void exit_with_locks(void) {
  struct flock lock = whole(F_WRLCK);
  must(fcntl(file, F_SETLK, &lock), "fcntl");
  start(exits_later, NULL);
  static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
  pthread_mutex_lock(&mutex);
  tell(begins[1], 'b');
  pthread_mutex_lock(&mutex);
}

static void trap(void) {
  int here = status_of(trap_here), there = status_of(trap_there);
  printf("a trap ends it: %d, and one of a thread does the same: %d\n", here != 0, here == there);
}
static void at_once(void) {
  int right = 0;
  for (int at = 0; at < TIMES; at++) {
    int status = status_of(exit_at_once);
    right += WIFEXITED(status) && WEXITSTATUS(status) == STATUS;
  }
  printf("threads that exit as they begin: %d of %d end the process\n", right, TIMES);
}
static void with_locks(void) {
  file = must(open("lock", O_RDWR | O_CREAT, 0600), "open");
  must(pipe(begins), "pipe");
  int status = status_of(exit_with_locks);
  struct flock lock = whole(F_WRLCK);
  printf("status %d, and the lock is free: %s\n", WEXITSTATUS(status), answer(fcntl(file, F_SETLK, &lock)));
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "trap") == 0) trap();
  if (strcmp(scene, "at-once") == 0) at_once();
  if (strcmp(scene, "locks") == 0) with_locks();
  return 0;
}

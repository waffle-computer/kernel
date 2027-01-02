// While the child sleeps, the Worker can enter another thread of its parent.
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include "common.h"

extern char **environ;
static _Thread_local volatile int local;
static atomic_int over;
enum { ROUNDS = 100 };

static void *other(void *arg) {
  local = -1;
  rest(1);
  if (local != -1) give_up("other thread");
  return arg;
}

static void *spawner(void *arg) {
  char *argv[] = {"sleep", "0.003", NULL};
  for (int round = 0; round < ROUNDS; round++) {
    local = round;
    pthread_t me = pthread_self();
    rest(1);
    pid_t pid;
    int error = posix_spawn(&pid, "/usr/bin/sleep", NULL, NULL, argv, environ);
    if (error) {
      errno = error;
      give_up("spawn");
    }
    if (local != round || !pthread_equal(me, pthread_self())) give_up("changed caller");
    int status;
    if (waitpid(pid, &status, 0) != pid || status != 0) give_up("child");
  }
  over = 1;
  return arg;
}

int main(void) {
  pthread_t parent = start(spawner, NULL);
  while (!over) {
    if (pthread_join(start(other, NULL), NULL)) give_up("other join");
  }
  if (pthread_join(parent, NULL)) give_up("parent join");
  puts("same caller");
}

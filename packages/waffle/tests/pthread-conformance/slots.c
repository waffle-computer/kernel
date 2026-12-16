// Threads that exit give their place back: a process at its thread cap that joins every thread,
// or waits for its detached threads to finish, can start as many again at once.
#include "fixture.h"
#include <semaphore.h>
#include <time.h>
#include <spawn.h>
#include <sys/wait.h>

#ifndef WAFFLE_MAX_PROCESS_THREADS
#error "build.ts passes the kernel's per-process thread cap"
#endif

enum {
  // Every round fills the process's thread cap.
  threads_per_round = WAFFLE_MAX_PROCESS_THREADS,
  rounds = 12,
  // Two processes cycling at their caps together fill the page's thread cap.
  pair_rounds = 4,
};

static sem_t finished;

static void *returns(void *arg) { return arg; }

static void *posts(void *arg) {
  REQUIRE(sem_post(&finished) == 0);
  return arg;
}

// Each round starts the cap's worth of threads right after the previous round's were joined.
static void joined(int count) {
  pthread_t threads[threads_per_round];
  for (int round = 0; round < count; round++) {
    for (int i = 0; i < threads_per_round; i++) threads[i] = start(returns, &threads[i]);
    for (int i = 0; i < threads_per_round; i++) REQUIRE(join(threads[i]) == &threads[i]);
  }
  say("joined %d threads in %d rounds\n", count * threads_per_round, count);
}

// The `Threads:` count of /proc/self/status: the process's threads that have not finished exiting.
static int live_threads(void) {
  FILE *status = fopen("/proc/self/status", "r");
  REQUIRE(status != NULL);
  char line[256];
  int threads = -1;
  while (threads < 0 && fgets(line, sizeof line, status)) sscanf(line, "Threads: %d", &threads);
  REQUIRE(fclose(status) == 0);
  REQUIRE(threads > 0);
  return threads;
}

// A detached thread's exit is visible only in /proc: wait until each one finished exiting.
static void await_detached_exits(void) {
  const struct timespec pause = {.tv_nsec = 1000000};
  while (live_threads() > 1) REQUIRE(nanosleep(&pause, NULL) == 0);
}

// Each round starts the cap's worth of detached threads once the previous round's have exited.
static void detached(void) {
  pthread_attr_t attr;
  REQUIRE(pthread_attr_init(&attr) == 0);
  REQUIRE(pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED) == 0);
  REQUIRE(sem_init(&finished, 0, 0) == 0);
  for (int round = 0; round < rounds; round++) {
    for (int i = 0; i < threads_per_round; i++) {
      pthread_t thread;
      REQUIRE(pthread_create(&thread, &attr, posts, NULL) == 0);
    }
    for (int i = 0; i < threads_per_round; i++) REQUIRE(sem_wait(&finished) == 0);
    await_detached_exits();
  }
  REQUIRE(sem_destroy(&finished) == 0);
  REQUIRE(pthread_attr_destroy(&attr) == 0);
  say("detached %d threads in %d rounds\n", rounds * threads_per_round, rounds);
}

// A child process cycles beside this one, so both hold their caps at once.
static void pair(char *self) {
  char *args[] = {self, "pair-child", NULL};
  char *env[] = {NULL};
  pid_t pid;
  REQUIRE(posix_spawn(&pid, self, NULL, NULL, args, env) == 0);
  pthread_t threads[threads_per_round];
  for (int round = 0; round < pair_rounds; round++) {
    for (int i = 0; i < threads_per_round; i++) threads[i] = start(returns, NULL);
    for (int i = 0; i < threads_per_round; i++) join(threads[i]);
  }
  int status;
  REQUIRE(waitpid(pid, &status, 0) == pid);
  REQUIRE(WIFEXITED(status) && WEXITSTATUS(status) == 0);
  say("pair joined %d threads in %d rounds\n", pair_rounds * threads_per_round, pair_rounds);
}

int main(int argc, char **argv) {
  REQUIRE(argc == 2);
  if (!strcmp(argv[1], "joined")) joined(rounds);
  else if (!strcmp(argv[1], "detached")) detached();
  else if (!strcmp(argv[1], "pair")) pair(argv[0]);
  else if (!strcmp(argv[1], "pair-child")) joined(pair_rounds);
  else return 2;
  return 0;
}

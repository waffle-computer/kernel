#define _GNU_SOURCE
#include "fixture.h"
#include "futex.h"
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>

// Futex waits that cannot sleep, because the value already changed or the timeout is zero. A thread
// that makes nothing else must still run its handlers, be canceled, stop, continue and die.

enum { settled_rounds = 1000 };
extern char **environ;
static char *program;
static _Atomic int word, rounds, handled;

/** One wait without a deadline, for a value the word does not hold. A stop may wake it early. */
static void pass(void) {
  REQUIRE(futex_wait(&word, 1, -1) != timed_out);
  atomic_fetch_add(&rounds, 1);
}
/** Wait until the other thread has made many of its waits. */
static void until_settled(void) {
  int from = atomic_load(&rounds);
  while (atomic_load(&rounds) < from + settled_rounds) sched_yield();
}

static void count(int signal) {
  (void)signal;
  atomic_fetch_add(&handled, 1);
}
static void *until_handled(void *arg) {
  while (!atomic_load(&handled)) pass();
  return arg;
}
static void *signal_later(void *target) {
  until_settled();
  REQUIRE(pthread_kill(*(pthread_t *)target, SIGUSR1) == 0);
  return NULL;
}
static void signaled(void) {
  struct sigaction action = {.sa_handler = count};
  REQUIRE(sigaction(SIGUSR1, &action, NULL) == 0);
  pthread_t self = pthread_self(), sender = start(signal_later, &self);
  until_handled(NULL);
  join(sender);
  say("the main thread ran its handler\n");
  atomic_store(&handled, 0);
  pthread_t other = start(until_handled, NULL);
  signal_later(&other);
  join(other);
  say("another thread ran its handler\n");
}

static void *until_canceled(void *arg) {
  for (;;) {
    pass();
    pthread_testcancel();
  }
  return arg;
}
static void canceled(void) {
  pthread_t thread = start(until_canceled, NULL);
  until_settled();
  void *result = NULL;
  REQUIRE(pthread_cancel(thread) == 0 && pthread_join(thread, &result) == 0);
  REQUIRE(result == PTHREAD_CANCELED);
  say("the thread was canceled\n");
}

static int ready;
static void *forever(void *arg) {
  for (;;) pass();
  return arg;
}
static void *report_settled(void *arg) {
  until_settled();
  REQUIRE(write(ready, "x", 1) == 1);
  forever(NULL);
  return arg;
}
/** Both threads make only such waits once the parent has heard from this child. */
static void child(const char *descriptor) {
  ready = atoi(descriptor);
  start(report_settled, NULL);
  forever(NULL);
}
static void stopped(void) {
  int ends[2], status;
  char descriptor[16], byte;
  REQUIRE(pipe(ends) == 0);
  snprintf(descriptor, sizeof descriptor, "%d", ends[1]);
  char *args[] = {program, "child", descriptor, NULL};
  pid_t pid;
  REQUIRE(posix_spawn(&pid, program, NULL, NULL, args, environ) == 0);
  REQUIRE(read(ends[0], &byte, 1) == 1);
  for (int round = 0; round < 3; ++round) {
    REQUIRE(kill(pid, SIGSTOP) == 0);
    REQUIRE(waitpid(pid, &status, WUNTRACED) == pid && WIFSTOPPED(status));
    REQUIRE(kill(pid, SIGCONT) == 0);
    REQUIRE(waitpid(pid, &status, WCONTINUED) == pid && WIFCONTINUED(status));
  }
  say("the process stopped and continued\n");
  REQUIRE(kill(pid, SIGKILL) == 0);
  REQUIRE(waitpid(pid, &status, 0) == pid);
  REQUIRE(WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL);
  say("and was killed\n");
}

static void answers(void) {
  static const int values[] = {0, 1, -1, INT32_MIN, INT32_MAX};
  for (size_t index = 0; index < sizeof values / sizeof *values; ++index) {
    int value = values[index];
    atomic_store(&word, value);
    REQUIRE(futex_wait(&word, value, 0) == timed_out);
    REQUIRE(futex_wait(&word, value, 1000) == timed_out);
    REQUIRE(futex_wait(&word, value ^ 1, 0) == mismatch);
    REQUIRE(futex_wait(&word, value ^ 1, -1) == mismatch);
  }
  say("each wait gave its own answer\n");
}

int main(int argc, char **argv) {
  program = argv[0];
  if (argc == 3 && !strcmp(argv[1], "child")) child(argv[2]);
  else if (argc != 2) check(0, "known arguments");
  else if (!strcmp(argv[1], "signal")) signaled();
  else if (!strcmp(argv[1], "cancel")) canceled();
  else if (!strcmp(argv[1], "stop")) stopped();
  else if (!strcmp(argv[1], "answers")) answers();
  else check(0, "known mode");
  return 0;
}

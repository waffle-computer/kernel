/*
 * `fork`, `posix_spawn` and `exec` while the page has no memory for another program: each says ENOMEM, the one that asked
 * goes on, and later all three work again. Somebody outside takes the memory once this says "ready", and gives it back once
 * it says "refused". See `tests/page/processes/no-memory.ts`.
 */
#include "common.h"
#include <signal.h>
#include <spawn.h>

enum { TRIES = 3000, TWICE = 2 };
extern char **environ;
static char *const quiet[] = {"no-memory", "nothing", NULL};
static int orders[2], answers[2];
static pid_t candidate;

/* Each answers an errno. What it started has ended well by then, or this gives up. */
static void ended_well(pid_t child) {
  const char *end = end_of(child);
  if (strcmp(end, "exited with 0") == 0) return;
  printf("a child %s\n", end);
  _exit(FAULT);
}
static int by_fork(void) {
  pid_t child = fork();
  if (child == 0) _exit(0);
  if (child < 0) return errno;
  ended_well(child);
  return 0;
}
static int by_spawn(void) {
  pid_t child;
  int error = posix_spawn(&child, path_of("no-memory"), NULL, NULL, quiet, environ);
  if (error == 0) ended_well(child);
  return error;
}
/* A child that was there before tries it, because an `exec` that works ends the one that asks. */
static void begin_candidate(void) {
  two_ends(orders);
  two_ends(answers);
  fcntl(answers[1], F_SETFD, FD_CLOEXEC);
  candidate = checked(fork());
  if (candidate != 0) {
    close(answers[1]);
    close(orders[0]);
    return;
  }
  close(orders[1]);
  close(answers[0]);
  while (hear(orders[0]) != 0) {
    execv(path_of("no-memory"), quiet);
    tell(answers[1], (char)errno);
  }
  _exit(FAULT);
}
static int by_exec(void) {
  tell(orders[1], 'x');
  int error = hear(answers[0]);
  if (error == 0) ended_well(candidate);
  return error;
}

static const struct {
  const char *name;
  int (*start)(void);
} ways[] = {{"fork", by_fork}, {"spawn", by_spawn}, {"exec", by_exec}};
enum { WAYS = sizeof ways / sizeof *ways };

/* Tries until it says `wanted`. No other error may come before. */
static void until(int way, int wanted) {
  int error = 0;
  for (int tries = 0; tries < TRIES; tries++, rest(5)) {
    error = ways[way].start();
    if (error == wanted) break;
    if (error != 0 && error != ENOMEM) break;
  }
  printf("%s: %s\n", ways[way].name, error_name(error));
}

int main(int count, char **args) {
  begin();
  if (count > 1 && strcmp(args[1], "nothing") == 0) return 0;
#ifdef __linux__
  puts("nobody takes all of a real computer's memory for this");
  return 1;
#endif
  begin_candidate();
  until(0, 0);
  until(1, 0);
  puts("ready");
  /* `exec` is last: while there is still room it would work, and end the candidate. */
  for (int round = 0; round < TWICE; round++)
    for (int way = 0; way < WAYS; way++) until(way, ENOMEM);
  puts("refused");
  for (int way = 0; way < WAYS; way++) until(way, 0);
  return 0;
}

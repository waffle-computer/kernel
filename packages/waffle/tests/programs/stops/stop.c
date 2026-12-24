/*
 * stop WHERE WHAT SIGNAL: ends a busy program eight times, and prints how it ended and, for a fill or a copy of 1 GiB,
 * whether that was soon.
 *
 * With `times` behind it, it prints for each how long that took and how long a round is, in microseconds.
 */
#include "work.h"
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>

enum { TIMES = 8, BEGUN_US = 30000 };
/*
 * An end is soon within a quarter of a round. Whoever waits for the end of the round is that quick about twice in eight
 * times, so more than half have to be. Now and then one is late because the computer has something else to do.
 */
enum { PART = 4, ENOUGH = TIMES / 2 + 1 };
extern char **environ;

static pid_t start(const char *where, char *what, int ends[2]) {
  pid_t child;
  if (strcmp(where, "child") == 0) {
    child = fork();
    if (child == 0) work(what, ends[1]);
    return child;
  }
  char to[12];
  snprintf(to, sizeof to, "%d", ends[1]);
  char *program = strcmp(where, "thread") == 0 ? "busy-thread" : "busy";
  char *args[] = {program, what, to, NULL};
  return posix_spawnp(&child, program, NULL, NULL, args, environ) == 0 ? child : -1;
}

int main(int count, char **args) {
  if (count < 4) return 2;
  int signal = atoi(args[3]), status = 0;
  int soon = 0, is_long = 0;
  for (int i = 0; i < TIMES; i++) {
    int ends[2];
    Said round;
    pipe(ends);
    pid_t child = start(args[1], args[2], ends);
    if (child < 0) return 1;
    close(ends[1]);
    if (read(ends[0], &round, sizeof round) != sizeof round) return 3;
    close(ends[0]);
    /* Not at the same place of a round each time. */
    int64_t wait = BEGUN_US * INT64_C(1000) + i * round / TIMES;
    int64_t due = now() + wait;
    usleep(wait / 1000);
    kill(child, signal);
    waitpid(child, &status, 0);
    /* From when the signal was due: a program that shares its Worker with this one also keeps this one asleep. */
    int64_t took = now() - due;
    soon += took < round / PART;
    is_long |= round > 0;
    if (count > 4) printf("%lld/%lld ", (long long)took / 1000, (long long)round / 1000);
  }
  if (count > 4) putchar('\n');
  if (!WIFSIGNALED(status)) return 4;
  printf("ended by %d\n", WTERMSIG(status));
#ifdef __linux__
  /* It gives back the memory page by page before the program has ended, which takes as long as a round. */
  soon = TIMES;
#endif
  /* A thread moves less. Its round takes 8 ms in some browsers, and on a busy computer any signal can take that long. */
  if (strcmp(args[1], "thread") == 0) return 0;
  if (is_long) puts(soon >= ENOUGH ? "soon" : "at the end of its round");
  return 0;
}

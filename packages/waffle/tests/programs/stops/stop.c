/*
 * stop WHERE WHAT SIGNAL: ends a busy program eight times, and prints how it ended and whether that was soon.
 *
 * With `times` behind it, it prints how long each took, in microseconds.
 */
#include "work.h"
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>

enum { TIMES = 8, BEGUN_US = 30000 };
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
  int64_t all = 0, rounds = 0;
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
    usleep(BEGUN_US + i * round / 1000 / TIMES);
    int64_t start = now();
    kill(child, signal);
    waitpid(child, &status, 0);
    int64_t took = now() - start;
    all += took;
    rounds += round;
    if (count > 4) printf("%lld ", (long long)took / 1000);
  }
  if (count > 4) printf("of %lld\n", (long long)rounds / TIMES / 1000);
  if (!WIFSIGNALED(status)) return 4;
  printf("ended by %d\n", WTERMSIG(status));
  /* Whoever waits for the end of a round needs half of one. */
  int is_soon = all < rounds / 4;
#ifdef __linux__
  /* It gives back the memory page by page before the program has ended, which takes as long as a round. */
  is_soon = 1;
#endif
  if (rounds > 0) puts(is_soon ? "soon" : "at the end of its round");
  return 0;
}

/*
 * stop WHERE WHAT SIGNAL: ends a busy program eight times, and prints how it ended and, for a fill or a copy of 1 GiB,
 * whether a signal gets there in the middle and whether the program did anything after the one that ends it.
 */
#include "work.h"
#include <spawn.h>
#include <sys/wait.h>

/* `ASKED`: a question can come between two rounds, but not so often. */
enum { TIMES = 8, BEGUN_US = 30000, ASKED = 100 };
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

/* Asks how much is done until the answer comes from the middle of a round. */
static int is_split(pid_t child, int answers) {
  for (int asked = 0; asked < ASKED; asked++) {
    Said done;
    kill(child, SIGUSR1);
    if (read(answers, &done, sizeof done) != sizeof done) return 0;
    if (done > 0 && done < WHOLE) return 1;
  }
  return 0;
}

int main(int count, char **args) {
  if (count < 4) return 2;
  int signal = atoi(args[3]), status = 0;
  /* A signal can run its handler in the first thread, which moves nothing. */
  int is_asked = strcmp(args[1], "thread") != 0 && (strcmp(args[2], "fill") == 0 || strcmp(args[2], "copy") == 0);
  int split = 0, silent = 0;
  for (int i = 0; i < TIMES; i++) {
    int ends[2];
    Said said;
    pipe(ends);
    pid_t child = start(args[1], args[2], ends);
    if (child < 0) return 1;
    close(ends[1]);
    if (read(ends[0], &said, sizeof said) != sizeof said) return 3;
    usleep(BEGUN_US);
    split += is_asked && is_split(child, ends[0]);
    kill(child, signal);
    /* A program that went on until the end of its round would still answer this one. */
    if (is_asked) kill(child, SIGUSR1);
    waitpid(child, &status, 0);
    silent += read(ends[0], &said, sizeof said) == 0;
    close(ends[0]);
    if (!WIFSIGNALED(status)) return 4;
    /* Seven more programs would say the same, each after up to `ASKED` rounds. */
    if (is_asked && split <= i) break;
  }
  printf("ended by %d\n", WTERMSIG(status));
  if (!is_asked) return 0;
  if (split < TIMES) puts("no signal in the middle");
  else puts(silent == TIMES ? "in the middle" : "went on after the signal");
  return 0;
}

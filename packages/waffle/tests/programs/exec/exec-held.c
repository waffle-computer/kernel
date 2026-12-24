/*
 * A thread calls exec and holds back a signal that it has just sent to its process. The first thread computes meanwhile and
 * has a handler. Either that handler runs, or the signal waits for the next program. Once in some hundred rounds the thread
 * takes the signal and has to leave before its handler has written anything, on Linux too, so a few may be missing.
 */
#define _GNU_SOURCE
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

/* FEW is in percent. */
enum { MOST_KB = 8192, KB = 1024, LOOKS = 100, FEW = 10 };
static char *self;
static char busy[MOST_KB * KB];

static void handler(int signal) { write(1, "h", 1); }
static sigset_t only_term(void) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGTERM);
  return set;
}
static void *call_exec(void *arg) {
  sigset_t set = only_term();
  pthread_sigmask(SIG_BLOCK, &set, NULL);
  kill(getpid(), SIGTERM);
  execlp(self, self, "next", (char *)NULL);
  _exit(9);
}
/* The more it computes between two calls, the later it learns that it has to leave. */
static void old_program(int kb) {
  int nowhere = open("/dev/null", O_WRONLY);
  signal(SIGTERM, handler);
  pthread_t thread;
  pthread_create(&thread, NULL, call_exec, NULL);
  for (;;) {
    memset(busy, 1, kb * KB);
    __asm__ volatile("" ::: "memory");
    write(nowhere, busy, 1);
  }
}
static int next_program(void) {
  const struct timespec pause = {0, 1000000};
  sigset_t waiting;
  for (int look = 0; look < LOOKS; look++) {
    sigpending(&waiting);
    if (sigismember(&waiting, SIGTERM)) {
      write(1, "w", 1);
      return 0;
    }
    nanosleep(&pause, NULL);
  }
  return 0;
}
/* Who got the signal: `h` for the handler of the old program, `w` when it waits in the next one. */
static char round_of(const char *kb) {
  int ends[2], status;
  char who = 0, more;
  pipe(ends);
  pid_t child = fork();
  if (child == 0) {
    dup2(ends[1], 1);
    close(ends[0]);
    close(ends[1]);
    execlp(self, self, "old", kb, (char *)NULL);
    _exit(9);
  }
  close(ends[1]);
  read(ends[0], &who, 1);
  int is_twice = read(ends[0], &more, 1) == 1;
  close(ends[0]);
  waitpid(child, &status, 0);
  if (status != 0) return 'f';
  return is_twice ? '2' : who;
}
static void check(const char *kb, int rounds) {
  int handled = 0, waits = 0, twice = 0, failed = 0;
  for (int round = 0; round < rounds; round++) {
    char who = round_of(kb);
    handled += who == 'h';
    waits += who == 'w';
    twice += who == '2';
    failed += who == 'f';
  }
  int lost = rounds - handled - waits - twice - failed;
  int is_right = twice == 0 && failed == 0 && lost * 100 <= rounds * FEW;
  printf("%s KB between two calls: %s\n", kb, is_right ? "right" : "wrong");
  fprintf(stderr, "%s KB: handled %d, waits %d, twice %d, failed %d, lost %d\n", kb, handled, waits, twice, failed, lost);
}
/* With a number: so many times as many rounds. */
int main(int count, char **args) {
  self = args[0];
  if (count == 2 && !strcmp(args[1], "next")) return next_program();
  if (count == 3 && !strcmp(args[1], "old")) old_program(atoi(args[2]));
  int times = count == 2 ? atoi(args[1]) : 1;
  check("256", 40 * times);
  check("8192", 20 * times);
  return 0;
}

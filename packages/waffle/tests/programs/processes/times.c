/* Who gets the processor's time of a child that has ended: only a parent that waited for it. */
#define _GNU_SOURCE
#include "common.h"
#include <signal.h>
#include <sys/resource.h>

enum { WORK_MS = 150, SOME_MS = 100, TICK_MS = 10, SLEEP_MS = 400 };

static long own_ms(void) {
  struct timespec used;
  clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &used);
  return used.tv_sec * 1000 + used.tv_nsec / MS_NS;
}
static void work(void) {
  for (volatile unsigned at = 0; own_ms() < WORK_MS;)
    for (int step = 0; step < 100000; step++) at += (unsigned)step;
}
/* Of the children that it waited for, from `/proc/self/stat`. */
static long children_ms(void) {
  static char text[TEXT];
  unsigned long user, system;
  read_path("/proc/self/stat", text, sizeof text);
  const char *rest_of_line = strrchr(text, ')');
  int found = sscanf(rest_of_line + 2, "%*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %*u %*u %lu %lu", &user, &system);
  return found == 2 ? (long)(user + system) * TICK_MS : -1;
}
static long ms_of(const struct rusage *usage) {
  return (usage->ru_utime.tv_sec + usage->ru_stime.tv_sec) * 1000 + (usage->ru_utime.tv_usec + usage->ru_stime.tv_usec) / 1000;
}
static int is_near(long ms, long wanted) { return ms >= wanted && ms < wanted * 4; }

static void collected(char **args) {
  (void)args;
  pid_t child = checked(fork());
  if (child == 0) {
    pid_t below = checked(fork());
    if (below == 0) {
      work();
      _exit(0);
    }
    end_of(below);
    work();
    _exit(3);
  }
  until_zombie(child);
  printf("looking at it brings nothing: %ld\n", children_ms());
  struct rusage usage;
  int status;
  printf("the wait takes it: %d, %s\n", wait4(child, &status, 0, &usage) == child, outcome(status));
  printf("it says the time of the child and of the child's child: %d\n", is_near(ms_of(&usage), 2 * SOME_MS));
  long got = children_ms();
  printf("the parent got as much: %d\n", is_near(got, 2 * SOME_MS));
  printf("again: %s, and nothing more: %d\n", answer(wait4(child, &status, 0, &usage)), children_ms() == got);
}
static void uncollected(char **args) {
  (void)args;
  signal(SIGCHLD, SIG_IGN);
  pid_t child = checked(fork());
  if (child == 0) {
    work();
    _exit(0);
  }
  printf("ended by itself: %s, the parent got %ld\n", end_of(child), children_ms());
  signal(SIGCHLD, SIG_DFL);
  int line[2];
  two_ends(line);
  child = checked(fork());
  if (child == 0) {
    pid_t below = checked(fork());
    if (below == 0) {
      work();
      _exit(0);
    }
    /* It ends without waiting, and this pipe has its end only when both are gone. */
    _exit(0);
  }
  close(line[1]);
  puts(end_of(child));
  hear(line[0]);
  printf("a child's child that nobody waited for: %d\n", children_ms() < SOME_MS);
}
static void stopped(char **args) {
  (void)args;
  pid_t child = checked(fork());
  if (child == 0) {
    work();
    raise(SIGSTOP);
    _exit(0);
  }
  struct rusage usage;
  int status;
  must(wait4(child, &status, WUNTRACED, &usage), "wait4");
  printf("%s after some time: %d\n", outcome(status), is_near(ms_of(&usage), SOME_MS));
  send_to(child, SIGCONT);
  must(wait4(child, &status, WCONTINUED, &usage), "wait4");
  /* It may have ended before the parent looked, and then nobody hears that it went on. */
  printf("nothing for the parent yet: %d\n", WIFCONTINUED(status) ? children_ms() == 0 : 1);
  if (WIFCONTINUED(status)) end_of(child);
  printf("at its end: %d\n", is_near(children_ms(), SOME_MS));
}
static void asleep(char **args) {
  (void)args;
  pid_t child = checked(fork());
  if (child == 0) {
    rest(SLEEP_MS);
    _exit(0);
  }
  struct rusage usage;
  int status;
  must(wait4(child, &status, 0, &usage), "wait4");
  printf("sleep takes no time of the processor: %d\n", ms_of(&usage) < SLEEP_MS / 2);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"collected", collected}, {"uncollected", uncollected}, {"stopped", stopped},
                                     {"asleep", asleep}, {0}},
              args);
}

/* Who gets the processor's time of a child that has ended: only a parent that waited for it. */
#include "common.h"
#include <signal.h>
#include <sys/resource.h>

enum { WORK_MS = 150, SOME_MS = 100, TICK_MS = 10, SLEEP_MS = 400, PROCESSES = 2 };

/* The time of this process, or of the children that it waited for, from `/proc/self/stat`. */
static long used_ms(int is_of_children) {
  static char text[TEXT];
  unsigned long own[2], children[2];
  read_path("/proc/self/stat", text, sizeof text);
  const char *rest_of_line = strrchr(text, ')');
  int found = sscanf(rest_of_line + 2, "%*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %lu %lu %lu %lu", &own[0], &own[1], &children[0], &children[1]);
  const unsigned long *wanted = is_of_children ? children : own;
  return found == 4 ? (long)(wanted[0] + wanted[1]) * TICK_MS : -1;
}
static long children_ms(void) { return used_ms(1); }
/* By its own time and not by the clock, because a process that waits for its turn uses none. */
static void work(void) {
  static volatile unsigned sum;
  long begun = used_ms(0);
  while (used_ms(0) - begun < WORK_MS)
    for (unsigned step = 0; step < 100000; step++) sum += step;
}
static long ms_of(const struct rusage *usage) {
  return (usage->ru_utime.tv_sec + usage->ru_stime.tv_sec) * 1000 + (usage->ru_utime.tv_usec + usage->ru_stime.tv_usec) / 1000;
}
/*
 * These processes work one after the other, so they have used no more than what has passed since `begun`. Time that is
 * counted twice is more than that.
 */
static const char *about(long ms, long wanted, long long begun) {
  static char texts[2][32];
  static int next;
  if (ms >= wanted && ms <= now_ms() - begun + PROCESSES * TICK_MS) return "right";
  char *text = texts[next++ % 2];
  snprintf(text, sizeof texts[0], "%ld ms", ms);
  return text;
}

/* A child that works, and so does its own child. */
static pid_t family(void) {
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
  return child;
}
static void collected(char **args) {
  (void)args;
  long long begun = now_ms();
  pid_t child = family();
  until_zombie(child);
  printf("looking at it brings nothing: %ld\n", children_ms());
  printf("the wait takes it: %s\n", end_of(child));
  long got = children_ms();
  printf("the time of the child and of its child: %s\n", about(got, 2 * SOME_MS, begun));
  const char *again = end_of(child);
  printf("again: %s, and nothing more: %d\n", again, children_ms() == got);
}
static void told(char **args) {
  (void)args;
  struct rusage usage;
  int status;
  long long begun = now_ms();
  must(wait4(family(), &status, 0, &usage), "wait4");
  printf("%s, the time of the child and of its child: %s\n", outcome(status), about(ms_of(&usage), 2 * SOME_MS, begun));
}
static void uncollected(char **args) {
  (void)args;
  signal(SIGCHLD, SIG_IGN);
  pid_t child = checked(fork());
  if (child == 0) {
    work();
    _exit(0);
  }
  /* Two steps, because a compiler may look at the time before the child has ended. */
  const char *end = end_of(child);
  printf("ended by itself: %s, the parent got %ld\n", end, children_ms());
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
  long long begun = now_ms();
  pid_t child = checked(fork());
  if (child == 0) {
    work();
    raise(SIGSTOP);
    _exit(0);
  }
  int status;
  printf("%s, ", news(child, WUNTRACED));
  printf("nothing for the parent yet: %d\n", children_ms() == 0);
  send_to(child, SIGCONT);
  must(waitpid(child, &status, WCONTINUED), "waitpid");
  /* It may have ended before the parent looked, and then nobody hears that it went on. */
  if (WIFCONTINUED(status)) end_of(child);
  printf("at its end: %s\n", about(children_ms(), SOME_MS, begun));
}
static void asleep(char **args) {
  (void)args;
  pid_t child = checked(fork());
  if (child == 0) {
    rest(SLEEP_MS);
    _exit(0);
  }
  puts(end_of(child));
  printf("sleep takes no time of the processor: %d\n", children_ms() < SLEEP_MS / 2);
}
static void told_stopped(char **args) {
  (void)args;
  long long begun = now_ms();
  pid_t child = checked(fork());
  if (child == 0) {
    work();
    raise(SIGSTOP);
    _exit(0);
  }
  struct rusage usage;
  int status;
  must(wait4(child, &status, WUNTRACED, &usage), "wait4");
  printf("%s, its time so far: %s\n", outcome(status), about(ms_of(&usage), SOME_MS, begun));
  send_to(child, SIGCONT);
  puts(end_of(child));
}

static void say_times(const char *when) {
  long own = used_ms(0), children = children_ms();
  printf("%s: its own %s, its children's %s\n", when, own >= SOME_MS ? "kept" : "none", children >= SOME_MS ? "kept" : "none");
}
static void after(char **args) {
  (void)args;
  say_times("the next program");
}
static void kept(char **args) {
  (void)args;
  pid_t child = checked(fork());
  if (child == 0) {
    work();
    _exit(0);
  }
  end_of(child);
  work();
  say_times("before");
  child = checked(fork());
  if (child == 0) {
    say_times("a forked child");
    _exit(0);
  }
  puts(end_of(child));
  char *command[] = {"spent", "after", NULL};
  execv(path_of("spent"), command);
  give_up("execv");
}
/* When this process began, in ticks since the start of the machine. */
static long long began(void) {
  static char text[TEXT];
  long long ticks = -1;
  read_path("/proc/self/stat", text, sizeof text);
  sscanf(strrchr(text, ')') + 2, "%*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %*u %*u %*d %*d %*d %*d %*d %*d %lld", &ticks);
  return ticks;
}
static void began_then(char **args) {
  printf("its next program: the same time: %d\n", began() == atoll(args[0]));
}
static void begins(char **args) {
  (void)args;
  long long parent = began();
  rest(SOME_MS);
  pid_t child = checked(fork());
  if (child == 0) {
    static char text[24];
    printf("a forked child began later: %d\n", began() - parent >= SOME_MS / TICK_MS - 1);
    snprintf(text, sizeof text, "%lld", began());
    rest(SOME_MS);
    char *command[] = {"spent", "began-then", text, NULL};
    execv(path_of("spent"), command);
    _exit(FAULT);
  }
  puts(end_of(child));
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"collected", collected}, {"uncollected", uncollected}, {"told", told}, {"stopped", stopped},
                                     {"told-stopped", told_stopped},
                                     {"asleep", asleep}, {"kept", kept}, {"after", after}, {"begins", begins},
                                     {"began-then", began_then}, {0}},
              args);
}

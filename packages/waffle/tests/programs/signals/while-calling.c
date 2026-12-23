/*
 * A signal that another thread sends has run its handler when the next call returns, whatever that call is and whether
 * it works. `thread` as an argument lets the second thread make the calls and the first one send.
 */
#include "threads.h"
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <sys/stat.h>
#include <sys/statvfs.h>

static atomic_int runs, wanted, sent;
static pthread_t caller;
static void count(int signal) { runs++; }

static int fd;
static int look(void) { struct stat info; return stat("/work/file", &info); }
static int look_for_nothing(void) { struct stat info; return stat("/work/nothing", &info); }
static int may_read(void) { return access("/work/file", R_OK); }
static int sizes(void) { struct statvfs info; return statvfs("/work", &info); }
static int open_it(void) { return (fd = open("/work/file", O_RDONLY)) < 0 ? -1 : 0; }
static int look_at_open(void) { struct stat info; return fstat(fd, &info); }
static int close_it(void) { return close(fd); }
static int clock_now(void) { struct timespec now; return clock_gettime(CLOCK_MONOTONIC, &now); }
static int own_number(void) { return getpid() > 0 ? 0 : -1; }
static int own_group(void) { return getpgid(0) >= 0 ? 0 : -1; }
static int ends[2];
static int make_pipe(void) { return pipe(ends); }
static int close_pipe(void) { return close(ends[0]) | close(ends[1]); }
static int copy;
static int copy_one(void) { return (copy = dup(1)) < 0 ? -1 : 0; }
static int close_copy(void) { return close(copy); }
static int read_mask(void) { sigset_t set; return sigprocmask(SIG_BLOCK, NULL, &set); }
static int read_pending(void) { sigset_t set; return sigpending(&set); }
static int wait_for_nobody(void) { return waitpid(-1, NULL, WNOHANG); }
static int start_nothing(void) { char *args[] = {"nothing", NULL}; return execv("/work/nothing", args); }
static int spawn_nothing(void) {
  char *args[] = {"nothing", NULL};
  pid_t child;
  errno = posix_spawn(&child, "/work/nothing", NULL, NULL, args, args + 1);
  return errno == 0 ? 0 : -1;
}

static const struct {
  const char *name;
  int (*call)(void);
} calls[] = {
    {"stat", look}, {"stat of nothing", look_for_nothing}, {"access", may_read}, {"statvfs", sizes},
    {"open", open_it}, {"fstat", look_at_open}, {"close", close_it}, {"close of a closed one", close_it},
    {"clock_gettime", clock_now}, {"getpid", own_number}, {"getpgid", own_group}, {"pipe", make_pipe},
    {"close of the pipe", close_pipe}, {"dup", copy_one}, {"close of the copy", close_copy},
    {"sigprocmask that looks", read_mask},
    {"sigpending", read_pending}, {"waitpid without children", wait_for_nobody}, {"execv of nothing", start_nothing},
    {"posix_spawn of nothing", spawn_nothing},
};
enum { CALLS = sizeof calls / sizeof *calls, ROUNDS = 20, MOST_ROUNDS = 400 };
struct seen {
  int late, result, error, differs;
  /* How often the call began while the signal waited, so that nothing but the call could let the handler run. */
  int waited;
};
static struct seen seen[CALLS];
static atomic_int is_over;

/*
 * A handler can run in a loop too, each time it begins anew. So this looks many times in one go, with some work between:
 * then the signal is mostly there before the loop begins anew. `seen.waited` counts how often that worked.
 */
static volatile int work;
#define WORK work++, work++, work++, work++, work++, work++, work++, work++;
#define LOOK WORK WORK WORK WORK if (sent >= round) return;
#define LOOKS LOOK LOOK LOOK LOOK LOOK LOOK LOOK LOOK
static void until_sent(int round) {
  for (;;) {
    LOOKS LOOKS LOOKS LOOKS LOOKS LOOKS LOOKS LOOKS
  }
}
static void *send(void *arg) {
  for (int round = 1;; round++) {
    while (wanted < round) {
      if (is_over) return NULL;
      sched_yield();
    }
    pthread_kill(caller, SIGUSR1);
    sent = round;
  }
}
static void try(int each, int round) {
  struct seen *here = &seen[each];
  int is_first = round <= CALLS;
  wanted = round;
  until_sent(round);
  int waits = runs < round;
  errno = 0;
  int result = calls[each].call();
  int handled = runs == round;
  int error = errno;
  here->waited += waits;
  here->late += !handled;
  if (is_first) here->result = result, here->error = error;
  here->differs += here->result != result || here->error != error;
  while (runs < round) sched_yield();
}
/* On Linux the handler runs at once, wherever the program is. */
static int each_had_to_wait(void) {
#ifndef __linux__
  for (int each = 0; each < CALLS; each++)
    if (seen[each].waited == 0) return 0;
#endif
  return 1;
}
static void *make_calls(void *arg) {
  signal(SIGUSR1, count);
  int round = 0;
  for (int at = 0; at < ROUNDS || (at < MOST_ROUNDS && !each_had_to_wait()); at++)
    for (int each = 0; each < CALLS; each++) try(each, ++round);
  is_over = 1;
  return NULL;
}

int main(int count, char **args) {
  begin();
  fclose(fopen("/work/file", "w"));
  pthread_t other;
  if (count > 1) {
    sigset_t set = set_of(SIGUSR1);
    pthread_create(&caller, NULL, make_calls, NULL);
    pthread_sigmask(SIG_BLOCK, &set, NULL);
    send(NULL);
    pthread_join(caller, NULL);
  } else {
    caller = pthread_self();
    pthread_create(&other, NULL, send, NULL);
    make_calls(NULL);
    pthread_join(other, NULL);
  }
  for (int each = 0; each < CALLS; each++) {
    struct seen *here = &seen[each];
    printf("%s: %d %s, late %d", calls[each].name, here->result, here->result < 0 ? error_name(here->error) : "", here->late);
    if (here->differs) printf(", another answer %d times", here->differs);
    puts("");
  }
  printf("each call had to let a handler run: %d\n", each_had_to_wait());
  return 0;
}

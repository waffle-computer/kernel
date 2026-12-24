/*
 * A signal comes, or a mask changes, while a thread runs another program and the first thread has not left the old one yet.
 * The parent sends it as soon as the thread is about to call exec, and a little later each time.
 */
#define _GNU_SOURCE
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define ROUNDS 12
#define STEP_NS 300000
/* The first thread leaves only between two of these. */
#define BUSY_BYTES (1 << 26)
/* For what must come. Only a wrong answer takes this long. */
#define PATIENCE_MS 2000
#define NOTHING 0
#define LOST 90
#define FAILED 91

enum How { DEFAULT, CAUGHT, BLOCKED, ALL_BLOCKED, IGNORED };
enum First { COMPUTES, CHANGES_ITS_MASK, SUSPENDS, EXITS };
struct Check {
  const char *name;
  int sent;
  enum How how;
  enum First first;
  /* What the caller of exec sends to itself, and holds back. */
  int own;
  /* What the next program finds, or 0 when the signal ends it. */
  int waiting;
  int blocked;
};
static const struct Check checks[] = {
    {"SIGTERM", SIGTERM, DEFAULT, COMPUTES, 0, 0, 0},
    {"SIGINT", SIGINT, DEFAULT, COMPUTES, 0, 0, 0},
    {"SIGKILL", SIGKILL, DEFAULT, COMPUTES, 0, 0, 0},
    {"SIGTERM, with a handler in the old program", SIGTERM, CAUGHT, COMPUTES, 0, 0, 0},
    {"SIGTERM, blocked", SIGTERM, BLOCKED, COMPUTES, 0, SIGTERM, SIGTERM},
    {"SIGTERM, ignored", SIGTERM, IGNORED, COMPUTES, 0, 0, 0},
    {"SIGKILL, and all is blocked", SIGKILL, ALL_BLOCKED, COMPUTES, 0, 0, 0},
    {"a signal that waits for the thread", 0, DEFAULT, COMPUTES, SIGUSR1, SIGUSR1, SIGUSR1},
    {"the first thread changes its mask", 0, DEFAULT, CHANGES_ITS_MASK, SIGUSR1, SIGUSR1, SIGUSR1},
    {"the first thread waits with another mask", 0, DEFAULT, SUSPENDS, SIGUSR1, SIGUSR1, SIGUSR1},
    {"the first thread exits", 0, DEFAULT, EXITS, SIGUSR1, SIGUSR1, SIGUSR1},
};
#define CHECKS (int)(sizeof checks / sizeof *checks)

static char *self;
static const struct Check *check;
static char busy[BUSY_BYTES];

/* The old program may still get it. Then it ends itself with it, so the answer is the same. */
static void pass_on(int number) {
  signal(number, SIG_DFL);
  kill(getpid(), number);
}
static void change_mask(int how, int signal) {
  sigset_t set;
  sigemptyset(&set);
  if (signal) sigaddset(&set, signal);
  pthread_sigmask(how, &set, NULL);
}
static void block_all(void) {
  sigset_t set;
  sigfillset(&set);
  pthread_sigmask(SIG_SETMASK, &set, NULL);
}
static void pause_ns(long ns) {
  struct timespec time = {ns / 1000000000, ns % 1000000000};
  nanosleep(&time, NULL);
}
static int only_one_in(const sigset_t *set) {
  int found = NOTHING;
  for (int signal = 1; signal < 32; signal++) {
    if (!sigismember(set, signal)) continue;
    if (found) return FAILED;
    found = signal;
  }
  return found;
}

/* The program after the exec. A signal that ends it may still be on its way, and one that waits too. */
static int next(void) {
  sigset_t waiting, blocked;
  const int ends = check->sent && check->how != IGNORED && !check->waiting;
  sigprocmask(SIG_BLOCK, NULL, &blocked);
  if (!ends && only_one_in(&blocked) != check->blocked) return FAILED;
  for (int ms = 0; ms < PATIENCE_MS; ms++) {
    sigpending(&waiting);
    if (!ends && only_one_in(&waiting) == check->waiting) return 0;
    pause_ns(1000000);
  }
  return LOST;
}

static void *call_exec(void *number) {
  if (check->own) {
    change_mask(SIG_SETMASK, check->own);
    pthread_kill(pthread_self(), check->own);
  }
  write(STDOUT_FILENO, "x", 1);
  execlp(self, self, "next", (char *)number, (char *)NULL);
  _exit(FAILED);
}
static void wait_with_another_mask(void) {
  sigset_t none;
  sigemptyset(&none);
  for (;;) sigsuspend(&none);
}
static void change_all_the_time(void) {
  for (;;) {
    change_mask(SIG_BLOCK, SIGUSR2);
    change_mask(SIG_UNBLOCK, SIGUSR2);
  }
}
static void compute(void) {
  for (;;) {
    memset(busy, 1, sizeof busy);
    atomic_signal_fence(memory_order_seq_cst);
  }
}
static void run_old_program(char *number) {
  pthread_t thread;
  if (check->how == CAUGHT) signal(check->sent, pass_on);
  if (check->how == IGNORED) signal(check->sent, SIG_IGN);
  if (check->how == BLOCKED) change_mask(SIG_SETMASK, check->sent);
  if (check->how == ALL_BLOCKED) block_all();
  if (pthread_create(&thread, NULL, call_exec, number)) _exit(FAILED);
  if (check->first == EXITS) pthread_exit(NULL);
  if (check->first == SUSPENDS) wait_with_another_mask();
  if (check->first == CHANGES_ITS_MASK) change_all_the_time();
  compute();
}

static int run_once(int round, char *number) {
  int ends[2], status;
  char byte;
  pipe(ends);
  fflush(stdout);
  const pid_t child = fork();
  if (child == 0) {
    dup2(ends[1], STDOUT_FILENO);
    close(ends[0]);
    close(ends[1]);
    execlp(self, self, "old", number, (char *)NULL);
    _exit(FAILED);
  }
  close(ends[1]);
  if (read(ends[0], &byte, 1) != 1) return FAILED;
  pause_ns((long)round * STEP_NS);
  if (check->sent && kill(child, check->sent)) return FAILED;
  if (waitpid(child, &status, 0) != child) return FAILED;
  close(ends[0]);
  return WIFSIGNALED(status) ? -WTERMSIG(status) : WEXITSTATUS(status);
}
static void tell(int result) {
  if (result < 0) printf("ended by signal %d", -result);
  else if (result == 0) printf("the next program finds what it should");
  else if (result == LOST) printf("the signal is lost");
  else printf("failed with %d", result);
}
int main(int count, char **arguments) {
  self = arguments[0];
  if (count == 3) {
    check = &checks[atoi(arguments[2])];
    if (!strcmp(arguments[1], "next")) return next();
    run_old_program(arguments[2]);
  }
  for (int number = 0; number < CHECKS; number++) {
    char text[8];
    int first = 0;
    check = &checks[number];
    snprintf(text, sizeof text, "%d", number);
    printf("%s: ", check->name);
    for (int round = 0; round < ROUNDS; round++) {
      const int result = run_once(round, text);
      if (round && result == first) continue;
      if (round) printf(", in round %d ", round);
      tell(result);
      first = result;
      if (result == LOST) break;
    }
    printf("\n");
  }
  return 0;
}

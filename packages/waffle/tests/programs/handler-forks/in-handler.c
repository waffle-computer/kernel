/* in-handler WHERE WHAT: a signal handler interrupts the program in WHERE, forks, and its child does WHAT. */
#include "../signals/common.h"
#include <setjmp.h>
#include <sys/time.h>

/* The stack of `DEEPEST` calls needs more memory than a program has for it at first. */
enum { TIMES = 3, DEEP = 40, DEEPEST = 3000, STATUS = 7, MIB = 1 << 20, KEPT = 6 * MIB / sizeof(unsigned) };
static const char *what;
static volatile sig_atomic_t handled, inner, is_child;
static pid_t children[TIMES];
static sigjmp_buf out;
static int is(const char *word, const char *other) { return strcmp(word, other) == 0; }

static void count(int signal) { inner++; }
/* More memory than the program begins with. Volatile, or the compiler leaves it out. */
static volatile unsigned *kept;
static void keep(void) {
  kept = malloc(KEPT * sizeof *kept);
  if (!kept) give_up("malloc");
  for (unsigned at = 0; at < KEPT; at++) kept[at] = at * 7;
}
static int is_kept(void) {
  for (unsigned at = 0; at < KEPT; at++)
    if (kept[at] != at * 7) return 0;
  return 1;
}
/* What a program has in its hands when it forks, many calls deep. */
__attribute__((noinline)) static double fork_below(int depth, long long whole, double part) {
  volatile char room[100];
  memset((void *)room, depth, sizeof room);
  double below = depth == 0 ? fork() : fork_below(depth - 1, whole + depth, part / 2 + 1);
  for (size_t at = 0; at < sizeof room; at++)
    if (room[at] != (char)depth) return -1;
  return whole > 0 && part > 0 ? below : -1;
}

static void end_child(void) {
  if (is(what, "exec")) {
    execl("/bin/sh", "sh", "-c", "exit 5", (char *)NULL);
    _exit(99);
  }
  if (is(what, "signal")) {
    handle(SIGUSR1, count, 0, 0);
    raise(SIGUSR1);
    kill(getpid(), SIGUSR1);
    _exit(inner);
  }
  if (is(what, "wait")) {
    rest(5);
    _exit(getppid() > 1 ? 4 : 0);
  }
  if (is(what, "fork")) {
    pid_t child = checked(fork());
    if (child == 0) _exit(is_kept() ? 3 : 9);
    int status = 0;
    while (waitpid(child, &status, 0) < 0 && errno == EINTR) continue;
    _exit(WIFEXITED(status) ? 10 + WEXITSTATUS(status) : 0);
  }
  if (is(what, "heap")) {
    /* What it gets now must not lie in what it has. */
    void *volatile more = malloc(4 * MIB);
    if (!more) _exit(8);
    memset(more, 0xee, 4 * MIB);
    _exit(is_kept() ? STATUS : 9);
  }
  /* Its memory is its own. */
  handled = 100;
  _exit(STATUS);
}
static void forks(int signal) {
  int number = handled;
  if (number == TIMES) return;
  double both[2] = {signal, 0.5};
  pid_t child;
  if (is(what, "vfork")) {
    child = vfork();
    if (child == 0) _exit(6);
  } else if (is(what, "deep")) child = (pid_t)fork_below(DEEP, 1, 1);
  else if (is(what, "deepest")) child = (pid_t)fork_below(DEEPEST, 1, 1);
  else child = fork();
  if (child == 0 && (is(what, "return") || is(what, "leave"))) {
    is_child = 1;
    handled = TIMES;
    if (is(what, "leave")) siglongjmp(out, 1);
    return;
  }
  if (child == 0) end_child();
  children[number] = child;
  handled = number + 1;
  if (both[0] != signal || both[1] != 0.5) puts("the handler has lost its values");
  if (is(what, "jump")) siglongjmp(out, 1);
}

/* One that jumps sets the next alarm after the jump. An alarm that waits would come before the jump is over, and be a part of it. */
static void alarm_every(int us) {
  struct itimerval time = {{0, is(what, "jump") ? 0 : us}, {0, us}};
  setitimer(ITIMER_REAL, &time, NULL);
}
/* Fails if it loses its place or a value. */
static int computes(void) {
  unsigned sum = 0, rounds = 0;
  while (handled < TIMES) {
    for (unsigned at = 0; at < 100000; at++) sum += at ^ rounds;
    rounds++;
  }
  unsigned again = 0;
  for (unsigned round = 0; round < rounds; round++)
    for (unsigned at = 0; at < 100000; at++) again += at ^ round;
  return sum == again;
}
static int is_interrupted_in(const char *where) {
  if (is(where, "loop")) return computes();
  while (handled < TIMES) {
    if (is(where, "raise")) raise(SIGALRM);
    else if (is(where, "pause") && pause() != -1) return 0;
    else if (is(where, "read")) read(0, &(char){0}, 1);
  }
  return 1;
}

int main(int count, char **args) {
  begin();
  what = args[2];
  handle(SIGALRM, forks, 0, 0);
  int is_large = is(what, "heap") || is(what, "fork");
  if (is_large) keep();
  int held[2];
  pipe(held);
  dup2(held[0], 0);
  volatile int jumps = 0;
  if (sigsetjmp(out, 1)) jumps++;
  if (!is(args[1], "raise")) alarm_every(3000);
  int is_right = is_interrupted_in(args[1]);
  alarm_every(0);
  if (is_large && !is_kept()) is_right = 0;
  if (is_child) _exit(is_right ? 8 : 9);
  printf("the program goes on %s", is_right ? "rightly" : "wrongly");
  printf(jumps ? ", after %d jumps\n" : "\n", jumps);
  for (int at = 0; at < TIMES; at++)
    printf("child %d %s\n", at + 1, children[at] > 0 ? news_of(children[at]) : "was not made");
  return 0;
}

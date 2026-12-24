/*
 * Process number 1. It runs only as that, because `kill(-1)` of any other process on a real Linux ends all that its user
 * has. `tests/kernel/process-one.main.test.ts` starts it, here and on Linux.
 */
#include "common.h"
#include <signal.h>
#include <sys/file.h>
#include <sys/reboot.h>
#include <sys/time.h>

enum { SURVIVOR_S = 60, EXITS_WITH = 42 };
static volatile sig_atomic_t handled;
static void on_signal(int signal) {
  (void)signal;
  handled++;
}
static pid_t sleeper(void) {
  pid_t child = checked(fork());
  if (child != 0) return child;
  sleep(SURVIVOR_S);
  _exit(1);
}

static void immune(char **args) {
  (void)args;
  pid_t other = sleeper();
  /* So that it would notice if the signal for all came here too. */
  signal(SIGUSR1, on_signal);
  pid_t attacker = checked(fork());
  if (attacker == 0) {
    const int signals[] = {0, SIGKILL, SIGTERM, SIGSTOP, SIGSEGV};
    for (int at = 0; at < 5; at++) printf("a child sends %d: %s\n", signals[at], answer(kill(1, signals[at])));
    printf("and to all: %s\n", answer(kill(-1, SIGUSR1)));
    _exit(0);
  }
  printf("the one that sent: %s\n", end_of(attacker));
  const char *end = end_of(other);
  printf("the other: %s, and number 1 heard nothing: %d\n", end, handled == 0);
  printf("itself: %s\n", answer(kill(getpid(), SIGTERM)));
  printf("raise: %d\n", raise(SIGHUP));
}
static void timer(char **args) {
  (void)args;
  struct itimerval once = {{0, 0}, {0, 20000}};
  setitimer(ITIMER_REAL, &once, NULL);
  rest(100);
  struct itimerval left;
  getitimer(ITIMER_REAL, &left);
  printf("a timer that nobody handles has come: %d\n", left.it_value.tv_sec == 0 && left.it_value.tv_usec == 0);
  signal(SIGALRM, on_signal);
  setitimer(ITIMER_REAL, &once, NULL);
  for (int waited = 0; waited < PATIENCE_MS && handled == 0; waited++) rest(1);
  printf("a handler runs: %d\n", (int)handled);
}
static void orphans(char **args) {
  (void)args;
  int fd = (int)must(open("/work/lock", O_RDWR | O_CREAT, 0644), "open"), told[2], go[2];
  two_ends(told);
  two_ends(go);
  pid_t child = checked(fork());
  if (child == 0) {
    pid_t below = checked(fork());
    if (below != 0) _exit(0);
    int own = (int)must(open("/work/lock", O_RDWR), "open");
    must(flock(own, LOCK_EX), "flock");
    for (int waited = 0; waited < PATIENCE_MS && getppid() != 1; waited++) rest(1);
    hear(go[0]);
    printf("its parent is now %d\n", (int)getppid());
    tell(told[1], 'r');
    _exit(77);
  }
  close(told[1]);
  printf("the parent: %s\n", end_of(child));
  tell(go[1], 'g');
  expect(told[0], 'r');
  siginfo_t info = {0};
  must(waitid(P_ALL, 0, &info, WEXITED), "waitid");
  printf("the orphan: ended with %d\n", info.si_status);
  printf("its lock is free: %s\n", answer(flock(fd, LOCK_EX | LOCK_NB)));
  printf("nobody is left: %s\n", news(-1, WNOHANG));
}
static void broken_pipe(char **args) {
  (void)args;
  int line[2];
  two_ends(line);
  close(line[0]);
  printf("nobody reads: %s\n", answer(write(line[1], "x", 1)));
  signal(SIGPIPE, on_signal);
  printf("with a handler: %s", answer(write(line[1], "x", 1)));
  printf(", it ran %d time\n", (int)handled);
}
static void next(char **args) {
  (void)args;
  static char text[TEXT];
  struct sigaction action;
  sigaction(SIGTERM, NULL, &action);
  printf("still %d below %d, the handler is gone: %d\n", (int)getpid(), (int)getppid(), action.sa_handler == SIG_DFL);
  printf("SIGTERM: %s\n", answer(kill(1, SIGTERM)));
  read_path("/proc/self/status", text, sizeof text);
  printf("status: Pid %s, PPid %s\n", field_of(text, "Pid:\t"), field_of(text, "PPid:\t"));
  read_path("/proc/1/cmdline", text, sizeof text);
  printf("cmdline: %s\n", text);
  _exit(EXITS_WITH);
}
static void replaced(char **args) {
  (void)args;
  signal(SIGTERM, on_signal);
  pid_t child = checked(fork());
  if (child == 0) _exit(getppid() == 1 && getpid() > 1 ? 0 : 1);
  printf("a child knows it: %s\n", end_of(child));
  char *command[] = {"next-init", "next", NULL};
  execv(path_of("init"), command);
  give_up("execv");
}
static void leaves(char **args) {
  sleeper();
  if (strcmp(args[0], "breaks") == 0) __builtin_trap();
  _exit(EXITS_WITH);
}
static void stays(char **args) {
  (void)args;
  sleeper();
  puts("it stays");
  for (;;) pause();
}
/* How our own system ends. On Linux only the machine's administrator may ask for it. */
static void ends(char **args) {
  sleeper();
  printf("nonsense: %s\n", answer(reboot(0x1234)));
  sync();
  const char *how = args[0];
  if (strcmp(how, "restart") == 0) reboot(RB_AUTOBOOT);
  if (strcmp(how, "halt") == 0) reboot(RB_HALT_SYSTEM);
  if (strcmp(how, "off") == 0) reboot(RB_POWER_OFF);
  puts("it goes on");
}

int main(int count, char **args) {
  (void)count;
  if (getpid() != 1) {
    puts("this is only for process number 1");
    return 1;
  }
  return play((const struct scene[]){{"immune", immune}, {"timer", timer}, {"orphans", orphans},
                                     {"broken-pipe", broken_pipe}, {"next", next}, {"replaced", replaced},
                                     {"leaves", leaves}, {"stays", stays}, {"ends", ends}, {0}},
              args);
}

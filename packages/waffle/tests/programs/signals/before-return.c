/* The handler of a signal has run when the call returns during which the signal came. */
#include "sender.h"
#include <signal.h>
#include <sys/uio.h>

enum { MORE = 2 << 20 };

static volatile sig_atomic_t runs;
static void count(int signal) { runs++; }
static void say(const char *call, int result) {
  int error = errno;
  int handled = runs;
  printf("%s: %d%s%s, handled %d\n", call, result, result < 0 ? " " : "", result < 0 ? error_name(error) : "", handled);
  runs = 0;
}
/* Before a call that a signal from the parent shall end. */
static void ask_for_signals(void) {
  please(OFTEN, SIGUSR1);
  runs = 0;
}
/* After it. How many came is chance, but one handler at least has run. */
static void say_ended(const char *call, int result) {
  int error = errno;
  int handled = runs > 0;
  enough();
  printf("%s: %d %s, handled %d\n", call, result, error_name(error), handled);
  runs = 0;
}
static void sends_itself(void) {
  signal(SIGUSR1, count);
  say("kill", kill(getpid(), SIGUSR1));
  /* In a group of its own, so that it reaches nobody else. */
  say("kill of the group", setpgid(0, 0) == 0 ? kill(0, SIGUSR1) : -1);
  sigset_t set = set_of(SIGUSR1);
  sigprocmask(SIG_BLOCK, &set, NULL);
  say("raise while it is blocked", raise(SIGUSR1));
  say("sigprocmask that only looks", sigprocmask(SIG_BLOCK, NULL, &set));
  say("sigprocmask that lets it through", sigprocmask(SIG_UNBLOCK, &set, NULL));
}
static void waits_for_children(void) {
  int status;
  handle(SIGCHLD, count, 0, SA_RESTART);
  pid_t child = checked(fork());
  if (child == 0) {
    rest(20);
    _exit(3);
  }
  say("waitpid of a child that ends", waitpid(child, &status, 0) == child ? 0 : -1);
  signal(SIGCHLD, SIG_DFL);

  handle(SIGUSR1, count, 0, 0);
  int hold[2];
  pipe(hold);
  pid_t waiting = checked(fork());
  if (waiting == 0) {
    close(hold[1]);
    hear(hold[0]);
    _exit(0);
  }
  ask_for_signals();
  say_ended("waitpid that a signal ends", waitpid(waiting, &status, 0));
  close(hold[0]);
  close(hold[1]);
  waitpid(waiting, NULL, 0);
}
/* The memory grows too, so a call that goes on has to look at it anew. */
static size_t memory_size(void) {
#ifdef __wasm__
  return __builtin_wasm_memory_size(0);
#else
  static size_t looks;
  return looks++;
#endif
}
static void count_and_tell(int signal) {
  runs++;
  say_handled();
  /* The last thing that it does, so that no call of its own comes in between. Kept, or the compiler leaves it out. */
  static char *volatile kept;
  char *more = kept = malloc(MORE);
  if (!more) give_up("malloc");
  more[MORE - 1] = 1;
}
static void pipes(void) {
  int ends[2];
  char byte;
  signal(SIGPIPE, count);
  pipe(ends);
  close(ends[0]);
  say("write without a reader", (int)write(ends[1], "x", 1));
  close(ends[1]);
  signal(SIGPIPE, SIG_DFL);

  handle(SIGUSR1, count, 0, 0);
  ask_for_signals();
  say_ended("read that a signal ends", (int)read(bytes[0], &byte, 1));

  handle(SIGUSR1, count_and_tell, 0, SA_RESTART);
  please(WITH_BYTE, SIGUSR1);
  char first[1], second[1] = {0};
  struct iovec parts[] = {{first, 1}, {second, 1}};
  size_t before = memory_size();
  int result = (int)readv(bytes[0], parts, 2);
  say("readv that goes on after five signals", result);
  printf("the memory grew: %d\n", memory_size() > before);
  printf("it has read %c, and left the second part alone: %d\n", first[0], second[0] == 0);
  /* The parent still waits for the other handlers then. */
  if (result != 1) exit(1);

  handle(SIGUSR1, count, 0, SA_RESTART);
  struct pollfd wait = {bytes[0], POLLIN, 0};
  ask_for_signals();
  say_ended("poll, which never goes on", poll(&wait, 1, PATIENCE_MS));
}
static void sleeps(void) {
  struct timespec asked = {PATIENCE_MS / 1000, 0}, left = {0, 0};
  handle(SIGUSR1, count, 0, SA_RESTART);
  ask_for_signals();
  say_ended("nanosleep, which never goes on", nanosleep(&asked, &left));
  printf("time is left: %d\n", left.tv_sec > 0);
  ask_for_signals();
  say_ended("pause", pause());

  sigset_t blocked = set_of(SIGUSR1), none, after;
  sigemptyset(&none);
  sigprocmask(SIG_BLOCK, &blocked, NULL);
  raise(SIGUSR1);
  say("sigsuspend with a signal that waits", sigsuspend(&none));
  sigprocmask(SIG_BLOCK, NULL, &after);
  printf("blocked again: %d\n", sigismember(&after, SIGUSR1));
  ask_for_signals();
  say_ended("sigsuspend that a signal ends", sigsuspend(&none));
  sigprocmask(SIG_UNBLOCK, &blocked, NULL);
}

static volatile sig_atomic_t order[4], steps;
static void inner(int signal) { order[steps++] = signal; }
static void outer(int signal) {
  order[steps++] = signal;
  kill(getpid(), SIGUSR2);
  order[steps++] = -signal;
}
static void a_call_in_a_handler(void) {
  handle(SIGUSR1, outer, 0, 0);
  handle(SIGUSR2, inner, 0, 0);
  kill(getpid(), SIGUSR1);
  printf("a call in a handler: %d %d %d\n", (int)order[0], (int)order[1], (int)order[2]);
}

int main(void) {
  begin_sender();
  sends_itself();
  waits_for_children();
  pipes();
  sleeps();
  a_call_in_a_handler();
  return 0;
}

/* `sigtimedwait` and `sigwaitinfo`. With an argument it is only who sent a signal. */
#include "sender.h"
#include <signal.h>

static volatile sig_atomic_t runs;
static void count(int signal) { runs++; }
static void say(const char *what, int result) {
  if (result < 0) printf("%s: %s\n", what, error_name(errno));
  else printf("%s: %d\n", what, result);
}

static void a_handler_ends_it(int flags, const char *what) {
  sigset_t wanted = set_of(SIGUSR1);
  handle(SIGUSR2, count, 0, flags);
  please(OFTEN, SIGUSR2);
  runs = 0;
  int result = sigwaitinfo(&wanted, NULL);
  int error = errno;
  int handled = runs > 0;
  enough();
  errno = error;
  say(what, result);
  printf("handled before it returned: %d\n", handled);
}
static void times(void) {
  sigset_t wanted = set_of(SIGUSR1);
  struct timespec none = {0, 0}, soon = {0, 20 * MS_NS}, negative = {-1, 0}, wrong = {0, 1000 * MS_NS}, below = {0, -1};
  say("no time", sigtimedwait(&wanted, NULL, &none));
  say("20 ms", sigtimedwait(&wanted, NULL, &soon));
  kill(getpid(), SIGUSR1);
  say("negative seconds", sigtimedwait(&wanted, NULL, &negative));
  say("a whole second of nanoseconds", sigtimedwait(&wanted, NULL, &wrong));
  say("negative nanoseconds", sigtimedwait(&wanted, NULL, &below));
  printf("still pending: %d\n", is_pending(SIGUSR1));
  say("then", sigtimedwait(&wanted, NULL, &none));
  printf("still pending: %d\n", is_pending(SIGUSR1));
}
static void the_lowest_first(void) {
  sigset_t wanted = both_of(SIGUSR1, SIGCHLD);
  struct timespec none = {0, 0};
  kill(getpid(), SIGCHLD);
  kill(getpid(), SIGUSR1);
  say("of two", sigtimedwait(&wanted, NULL, &none));
  say("then", sigtimedwait(&wanted, NULL, &none));
}
static void only_what_it_asks_for(void) {
  sigset_t wanted = set_of(SIGUSR1), other = set_of(SIGCHLD);
  struct timespec none = {0, 0};
  kill(getpid(), SIGCHLD);
  say("another signal waits", sigtimedwait(&wanted, NULL, &none));
  say("it is still there", sigtimedwait(&other, NULL, &none));
}
/* These two can neither be blocked nor waited for. */
static void not_for_waiting(void) {
  sigset_t wanted = both_of(SIGKILL, SIGSTOP);
  struct timespec soon = {0, 20 * MS_NS};
  say("KILL and STOP", sigtimedwait(&wanted, NULL, &soon));
}
static void who_sent_it(void) {
  sigset_t wanted = both_of(SIGCHLD, SIGUSR1);
  siginfo_t info;
  please(ONCE, SIGUSR1);
  memset(&info, 0, sizeof info);
  int result = sigwaitinfo(&wanted, &info);
  printf("%d sent with kill: %d, by the parent: %d\n", result, info.si_code == SI_USER, info.si_pid == getppid());
}
static void what_a_child_did(void) {
  sigset_t wanted = both_of(SIGCHLD, SIGUSR1);
  siginfo_t info;
  pid_t child = checked(fork());
  if (child == 0) _exit(3);
  memset(&info, 0, sizeof info);
  int result = sigwaitinfo(&wanted, &info);
  printf("%d from the child: %d, it exited: %d, with %d\n", result, info.si_pid == child, info.si_code == CLD_EXITED,
         info.si_status);
  waitpid(child, NULL, 0);
}

int main(int count, char **args) {
  begin_sender();
  sigset_t blocked = both_of(SIGUSR1, SIGCHLD);
  sigprocmask(SIG_BLOCK, &blocked, NULL);
  if (count > 1) {
    who_sent_it();
    return 0;
  }
  a_handler_ends_it(0, "a handler for another signal");
  a_handler_ends_it(SA_RESTART, "the same with SA_RESTART");
  times();
  the_lowest_first();
  only_what_it_asks_for();
  not_for_waiting();
  what_a_child_did();
  return 0;
}

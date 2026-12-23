/*
 * When a parent can see that a child has ended, SIGCHLD has come. The parent blocks it, so it can look whether it waits.
 * The argument says how the parent sees it.
 */
#include "common.h"
#include <signal.h>

enum { ROUNDS = 30 };
static void nothing(int signal) {}

/* Each looks again and again until the child has ended, and doesn't wait itself. */
static int by_waitid(pid_t child) {
  siginfo_t info = {0};
  waitid(P_PID, child, &info, WEXITED | WNOHANG | WNOWAIT);
  return info.si_pid == child;
}
static int by_waitpid(pid_t child) { return waitpid(child, NULL, WNOHANG) == child; }
/* It leaves by itself, so the parent has no child any more. */
static int by_no_child(pid_t child) { return waitpid(child, NULL, WNOHANG) < 0 && errno == ECHILD; }
static int by_kill(pid_t child) { return kill(child, 0) < 0 && errno == ESRCH; }

static const struct {
  const char *name;
  int (*has_ended)(pid_t child);
  int flags;
} ways[] = {
    {"waitid", by_waitid, 0},
    {"waitpid", by_waitpid, 0},
    {"no child is left", by_no_child, SA_NOCLDWAIT},
    {"its number is gone", by_kill, SA_NOCLDWAIT},
};

/* When the handler runs, the child can be waited for. */
static volatile sig_atomic_t found;
static void take_child(int signal) { found += waitpid(-1, NULL, WNOHANG) > 0; }
static void in_the_handler(void) {
  sigset_t none;
  sigemptyset(&none);
  handle(SIGCHLD, take_child, 0, 0);
  for (int round = 0; round < ROUNDS; round++) {
    if (checked(fork()) == 0) _exit(3);
    sigsuspend(&none);
  }
  printf("the handler finds the child: %d of %d times\n", (int)found, ROUNDS);
}

static const char *news_now(pid_t child, int events) {
  siginfo_t info = {0};
  waitid(P_PID, child, &info, events | WNOHANG);
  if (info.si_pid != child) return "nothing";
  return info.si_code == CLD_STOPPED ? "stopped" : "continued";
}
/* Nobody took the news of the stop when the child goes on. */
static void only_the_last_news(void) {
  pid_t child = checked(fork());
  if (child == 0)
    for (;;) pause();
  siginfo_t info = {0};
  send_to(child, SIGSTOP);
  waitid(P_PID, child, &info, WSTOPPED | WNOWAIT);
  send_to(child, SIGCONT);
  printf("after a stop and SIGCONT: %s, ", news_now(child, WSTOPPED));
  printf("%s, ", news_now(child, WCONTINUED));
  printf("then %s\n", news_now(child, WSTOPPED | WCONTINUED));
  send_to(child, SIGKILL);
  puts(news_of(child));
}

int main(void) {
  begin();
  only_the_last_news();
  printf("a wrong option: %s\n", waitpid(-1, NULL, 0x100) < 0 ? error_name(errno) : "taken");
  sigset_t set = set_of(SIGCHLD);
  sigprocmask(SIG_BLOCK, &set, NULL);
  in_the_handler();
  for (int at = 0; at < 4; at++) {
    int waits = 0;
    handle(SIGCHLD, nothing, 0, ways[at].flags);
    for (int round = 0; round < ROUNDS; round++) {
      pid_t child = checked(fork());
      if (child == 0) _exit(3);
      while (!ways[at].has_ended(child)) continue;
      waits += is_pending(SIGCHLD);
      while (waitpid(child, NULL, 0) < 0 && errno == EINTR) continue;
      /* Nothing of this round is left for the next one. */
      struct timespec none = {0, 0};
      sigtimedwait(&set, NULL, &none);
    }
    printf("%s: SIGCHLD waits %d of %d times\n", ways[at].name, waits, ROUNDS);
  }
  return 0;
}

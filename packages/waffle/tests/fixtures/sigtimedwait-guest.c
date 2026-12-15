// Compiled C conformance fixture for POSIX sigtimedwait, sigwaitinfo, and sigwait.
// Deliberately installs no signal handlers so it also serves as an import-hygiene probe
// (imports runtime_proc.sigtimedwait without claim_signal or __waffle_signal_dispatch).
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static void fail(const char *expr, int line) {
  fprintf(stderr, "FAIL line %d: %s (errno=%d)\n", line, expr, errno);
  fflush(stderr);
  _exit(2);
}

#define CHECK(cond)            \
  do {                         \
    if (!(cond))               \
      fail(#cond, __LINE__);   \
  } while (0)

int main(void) {
  int fds[2];
  CHECK(pipe(fds) == 0);
  CHECK(close(fds[0]) == 0);

  // 1. Block SIGPIPE, write to closed pipe -> EPIPE + pending SIGPIPE, drain with
  //    zero-timeout sigtimedwait(&set, NULL, &zerotime), verify sigpending is clear,
  //    and restore original mask without terminating.
  sigset_t pipe_set, old_mask, pend;
  CHECK(sigemptyset(&pipe_set) == 0);
  CHECK(sigaddset(&pipe_set, SIGPIPE) == 0);
  CHECK(sigprocmask(SIG_BLOCK, &pipe_set, &old_mask) == 0);

  errno = 0;
  CHECK(write(fds[1], "x", 1) == -1 && errno == EPIPE);
  CHECK(sigpending(&pend) == 0 && sigismember(&pend, SIGPIPE) == 1);

  struct timespec zerotime = {0, 0};
  int sig = sigtimedwait(&pipe_set, NULL, &zerotime);
  CHECK(sig == SIGPIPE);
  CHECK(sigpending(&pend) == 0 && sigismember(&pend, SIGPIPE) == 0);
  CHECK(sigprocmask(SIG_SETMASK, &old_mask, NULL) == 0);
  CHECK(close(fds[1]) == 0);
  printf("sigpipe-drain: sig=%d\n", sig);

  // 2. Second zero-timeout sigtimedwait returns -1 with EAGAIN and leaves info untouched.
  siginfo_t info;
  memset(&info, 0x5a, sizeof info);
  siginfo_t sentinel = info;
  errno = 0;
  CHECK(sigtimedwait(&pipe_set, &info, &zerotime) == -1 && errno == EAGAIN);
  CHECK(memcmp(&info, &sentinel, sizeof info) == 0);
  printf("sigtimedwait-eagain: ok\n");

  // 3. sigwaitinfo consumes blocked SIGUSR1 and populates si_signo.
  sigset_t usr1_set;
  CHECK(sigemptyset(&usr1_set) == 0);
  CHECK(sigaddset(&usr1_set, SIGUSR1) == 0);
  CHECK(sigprocmask(SIG_BLOCK, &usr1_set, &old_mask) == 0);
  CHECK(raise(SIGUSR1) == 0);

  memset(&info, 0x5a, sizeof info);
  sig = sigwaitinfo(&usr1_set, &info);
  CHECK(sig == SIGUSR1 && info.si_signo == SIGUSR1);
  CHECK(sigpending(&pend) == 0 && sigismember(&pend, SIGUSR1) == 0);
  printf("sigwaitinfo: sig=%d si_signo=%d\n", sig, info.si_signo);

  // 4. sigwait consumes blocked SIGUSR1, sets *sig == SIGUSR1, returns 0, and preserves errno.
  CHECK(raise(SIGUSR1) == 0);
  int out_sig = -1;
  errno = ENOENT;
  int rc = sigwait(&usr1_set, &out_sig);
  CHECK(rc == 0 && out_sig == SIGUSR1 && errno == ENOENT);
  CHECK(sigpending(&pend) == 0 && sigismember(&pend, SIGUSR1) == 0);
  CHECK(sigprocmask(SIG_SETMASK, &old_mask, NULL) == 0);
  printf("sigwait: rc=%d sig=%d errno_preserved=1\n", rc, out_sig);

  fflush(stdout);
  return 0;
}

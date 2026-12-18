// Differential Linux-parity fixture for realtime signals and sigqueue: the
// SIGRTMIN..SIGRTMAX range and its reserved neighbors, queued values, the SA_SIGINFO handler's sender, sigqueue's errors and
// syscall's ENOSYS. Built natively and against Waffle's libc; both print
// libc-signals-parity.expected. SIGRTMIN is 34 in glibc and 35 in musl and
// Waffle, so the output names the range, never the number.
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "libc-fixture.h"

#ifdef __wasi__
#include <wasi/waffle_siginfo.h>
// libc reports a sender's uid only when its record is the kernel's 24 bytes, which hold the uid.
enum { KERNEL_RECORD_BYTES = 24 };
static uid_t sender_uid(void) {
  return WAFFLE_RAW_SIGINFO_SIZE == KERNEL_RECORD_BYTES ? getuid() : 0;
}
#else
static uid_t sender_uid(void) { return getuid(); }
#endif

enum { FIRST_VALUE = 41, INVALID_SIGNAL = 65, UNKNOWN_SYSCALL = 100000 };

static const char *error_name(int error) {
  switch (error) {
  case 0:
    return "ok";
  case EINVAL:
    return "EINVAL";
  case ESRCH:
    return "ESRCH";
  case EPERM:
    return "EPERM";
  case ENOSYS:
    return "ENOSYS";
  case EAGAIN:
    return "EAGAIN";
  default:
    return "other";
  }
}

static const char *outcome(long result) {
  return error_name(result < 0 ? errno : 0);
}

static void check_range(void) {
  sigset_t set;
  check(sigemptyset(&set) == 0, "sigemptyset");
  // Both libcs keep the signals just below SIGRTMIN for their threads.
  const char *below = outcome(sigaddset(&set, SIGRTMIN - 1));
  const char *first = outcome(sigaddset(&set, SIGRTMIN));
  const char *last = outcome(sigaddset(&set, SIGRTMAX));
  const char *above = outcome(sigaddset(&set, SIGRTMAX + 1));
  say("range: rtmin<rtmax=%d rtmax=%d below=%s first=%s last=%s above=%s\n",
      SIGRTMIN < SIGRTMAX, SIGRTMAX, below, first, last, above);
}

// A blocked signal keeps its sender's value until it is taken, and a second
// standard signal merges into the pending one. Linux also queues further
// instances of a realtime signal; Waffle keeps one pending delivery per
// signal, so this case sends each signal's second instance only where both
// systems agree.
static void check_queue(void) {
  sigset_t set;
  check(sigemptyset(&set) == 0 && sigaddset(&set, SIGRTMIN) == 0, "rt set");
  check(sigaddset(&set, SIGUSR1) == 0, "usr1 set");
  check(sigprocmask(SIG_BLOCK, &set, NULL) == 0, "block");
  union sigval value = {.sival_int = FIRST_VALUE};
  check(sigqueue(getpid(), SIGRTMIN, value) == 0, "sigqueue rt");
  check(sigqueue(getpid(), SIGUSR1, value) == 0, "sigqueue usr1");
  value.sival_int = FIRST_VALUE + 1;
  check(sigqueue(getpid(), SIGUSR1, value) == 0, "sigqueue usr1 again");
  sigset_t pending;
  check(sigpending(&pending) == 0, "sigpending");
  int both = sigismember(&pending, SIGRTMIN) == 1 && sigismember(&pending, SIGUSR1) == 1;

  struct timespec now = {0, 0};
  sigset_t rt;
  check(sigemptyset(&rt) == 0 && sigaddset(&rt, SIGRTMIN) == 0, "rt wait set");
  siginfo_t info;
  check(sigtimedwait(&rt, &info, &now) == SIGRTMIN, "take rt");
  int rt_value = info.si_code == SI_QUEUE && info.si_value.sival_int == FIRST_VALUE;
  int sender = info.si_pid == getpid() && info.si_uid == sender_uid();
  const char *drained = outcome(sigtimedwait(&rt, &info, &now));
  sigset_t usr1;
  check(sigemptyset(&usr1) == 0 && sigaddset(&usr1, SIGUSR1) == 0, "usr1 wait set");
  check(sigtimedwait(&usr1, &info, &now) == SIGUSR1, "take usr1");
  int first_value = info.si_value.sival_int == FIRST_VALUE;
  const char *merged = outcome(sigtimedwait(&usr1, &info, &now));
  say("queue: pending=%d rt-value=%d sender=%d rt-after=%s usr1-first-value=%d usr1-after=%s\n",
      both, rt_value, sender, drained, first_value, merged);
  check(sigprocmask(SIG_UNBLOCK, &set, NULL) == 0, "unblock");
}

static volatile sig_atomic_t handled_code, handled_value, handled_sender;

static void on_queued(int sig, siginfo_t *info, void *context) {
  (void)context;
  handled_code = sig == SIGRTMIN && info->si_code == SI_QUEUE;
  handled_value = info->si_value.sival_int;
  handled_sender = info->si_pid == getpid() && info->si_uid == sender_uid();
}

static void check_handler(void) {
  struct sigaction action, old;
  memset(&action, 0, sizeof action);
  action.sa_sigaction = on_queued;
  action.sa_flags = SA_SIGINFO;
  check(sigemptyset(&action.sa_mask) == 0, "handler mask");
  check(sigaction(SIGRTMIN, &action, &old) == 0, "install handler");
  union sigval value = {.sival_int = FIRST_VALUE};
  check(sigqueue(getpid(), SIGRTMIN, value) == 0, "sigqueue to handler");
  say("handler: queued=%d value=%d sender=%d\n", (int)handled_code, (int)handled_value,
      (int)handled_sender);
  check(sigaction(SIGRTMIN, &old, NULL) == 0, "restore handler");
}

static void check_errors(void) {
  union sigval value = {.sival_int = 0};
  const char *probe = outcome(sigqueue(getpid(), 0, value));
  const char *invalid = outcome(sigqueue(getpid(), INVALID_SIGNAL, value));
  const char *no_pid = outcome(sigqueue(0, SIGUSR2, value));
  say("sigqueue: probe=%s invalid=%s pid0=%s\n", probe, invalid, no_pid);
  say("syscall: unknown=%s\n", outcome(syscall(UNKNOWN_SYSCALL)));
}

int main(void) {
  check_range();
  check_queue();
  check_handler();
  check_errors();
  return 0;
}

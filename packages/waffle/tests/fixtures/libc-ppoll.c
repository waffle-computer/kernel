// ppoll and pselect under a temporary signal mask, and waits that only a signal ends. The expected output is this program's on Linux.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/select.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#define SOON_USEC 30000
#define SHORT_NSEC 20000000L
// 2^64 nanoseconds, which wrap to a zero timeout, and the same rounded up to a microsecond.
#define WRAP_SEC 18446744073
#define WRAP_NSEC 709551616
#define WRAP_USEC 709552

// One wait on a pipe's read end, or on nothing when fd is negative.
typedef int (*wait_call)(int fd, const struct timespec *timeout, const sigset_t *mask);

static int ppoll_wait(int fd, const struct timespec *timeout, const sigset_t *mask) {
  struct pollfd entry = {.fd = fd, .events = POLLIN};
  return ppoll(&entry, fd < 0 ? 0 : 1, timeout, mask);
}

static int pselect_wait(int fd, const struct timespec *timeout, const sigset_t *mask) {
  if (fd < 0) return pselect(0, NULL, NULL, NULL, timeout, mask);
  fd_set reads;
  FD_ZERO(&reads);
  FD_SET(fd, &reads);
  return pselect(fd + 1, &reads, NULL, NULL, timeout, mask);
}

static const char *error_name(int error) {
  switch (error) {
  case EINTR: return "EINTR";
  case EINVAL: return "EINVAL";
  case EBADF: return "EBADF";
  default: return strerror(error);
  }
}

static const char *name;
static wait_call wait_on;
static int idle_fd, ready_fd;
static volatile sig_atomic_t handled, usr2_in_handler;

static void on_signal(int sig) {
  sigset_t current;
  (void)sig;
  sigprocmask(SIG_BLOCK, NULL, &current);
  usr2_in_handler = sigismember(&current, SIGUSR2);
  handled++;
}

static sigset_t set_of(int sig) {
  sigset_t set;
  sigemptyset(&set);
  if (sig) sigaddset(&set, sig);
  return set;
}

// The caller blocks SIGUSR1 and SIGALRM for the whole run.
static void block_signals(void) {
  sigset_t blocked = set_of(SIGUSR1);
  sigaddset(&blocked, SIGALRM);
  sigprocmask(SIG_SETMASK, &blocked, NULL);
}

static void arm(void) {
  struct itimerval soon = {.it_value = {.tv_usec = SOON_USEC}};
  setitimer(ITIMER_REAL, &soon, NULL);
}

static void report(const char *what, int fd, const struct timespec *timeout,
                   const sigset_t *mask) {
  handled = usr2_in_handler = 0;
  errno = 0;
  int got = wait_on(fd, timeout, mask);
  const char *error = got < 0 ? error_name(errno) : "-";
  sigset_t after, pending;
  sigprocmask(SIG_BLOCK, NULL, &after);
  sigpending(&pending);
  printf("%s %s: %d %s handled=%d usr2-blocked-in-handler=%d after=%d%d%d pending=%d\n", name, what,
         got, error, (int)handled, (int)usr2_in_handler, sigismember(&after, SIGUSR1),
         sigismember(&after, SIGALRM), sigismember(&after, SIGUSR2),
         sigismember(&pending, SIGUSR1) || sigismember(&pending, SIGALRM));
  fflush(stdout);
}

// Takes what a case left pending, so the next one starts clean.
static void drain(void) {
  sigset_t none = set_of(0);
  sigprocmask(SIG_SETMASK, &none, NULL);
  block_signals();
}

static void run(const char *label, wait_call call) {
  const struct timespec zero = {0, 0}, brief = {0, SHORT_NSEC}, invalid = {0, 1000000000};
  const sigset_t open_mask = set_of(SIGUSR2), same = set_of(SIGUSR1), none = set_of(0);
  name = label;
  wait_on = call;

  raise(SIGUSR1);
  report("pending before", idle_fd, NULL, &open_mask);
  arm();
  report("arrives during", idle_fd, NULL, &open_mask);
  arm();
  report("nothing to watch", -1, NULL, &none);
  raise(SIGUSR1);
  report("pending, zero timeout", idle_fd, &zero, &open_mask);
  raise(SIGUSR1);
  report("still blocked", idle_fd, &brief, &same);
  report("still blocked, zero timeout", idle_fd, &zero, &same);
  report("ready and still blocked", ready_fd, NULL, &same);
  report("null mask", idle_fd, &brief, NULL);
  drain();
  raise(SIGUSR1);
  report("ready and pending", ready_fd, NULL, &open_mask);
  drain();
  raise(SIGUSR1);
  report("bad timeout", idle_fd, &invalid, &open_mask);
  drain();
  report("ready", ready_fd, NULL, &open_mask);
  report("timeout", idle_fd, &brief, &open_mask);
  report("zero timeout", idle_fd, &zero, &open_mask);

  sigset_t full;
  sigfillset(&full);
  report("full mask", idle_fd, &zero, &full);

  struct timespec kept = {5, 7};
  report("kept timeout", ready_fd, &kept, &open_mask);
  printf("%s timeout after: %d %ld\n", label, (int)kept.tv_sec, kept.tv_nsec);
}

static int poll_nothing(void) { return poll(NULL, 0, -1); }

static int ppoll_nothing(void) { return ppoll(NULL, 0, NULL, NULL); }

static int poll_negative(void) {
  struct pollfd entries[] = {{.fd = -1, .events = POLLIN, .revents = POLLIN},
                             {.fd = -2, .revents = POLLIN}};
  int got = poll(entries, 2, -1);
  int error = errno;
  printf("revents=%d%d ", entries[0].revents, entries[1].revents);
  errno = error;
  return got;
}

static int ppoll_long(void) {
  struct timespec timeout = {WRAP_SEC, WRAP_NSEC};
  struct pollfd entry = {.fd = idle_fd, .events = POLLIN};
  return ppoll(&entry, 1, &timeout, NULL);
}

static int pselect_long(void) {
  struct timespec timeout = {WRAP_SEC, WRAP_NSEC};
  return pselect(0, NULL, NULL, NULL, &timeout, NULL);
}

static int select_long(void) {
  struct timeval timeout = {WRAP_SEC, WRAP_USEC};
  return select(0, NULL, NULL, NULL, &timeout);
}

// Linux carries whole seconds in tv_usec into tv_sec.
static int select_microseconds(void) {
  struct timeval timeout = {1000, 1000000};
  return select(0, NULL, NULL, NULL, &timeout);
}

// Without a mask, a signal can arrive just before the wait starts. The timer repeats, so the next
// one ends the wait.
static void until_signal(const char *what, int (*wait)(void)) {
  const struct itimerval repeating = {{0, SOON_USEC}, {0, SOON_USEC}}, off = {0};
  const sigset_t none = set_of(0);
  handled = 0;
  sigprocmask(SIG_SETMASK, &none, NULL);
  setitimer(ITIMER_REAL, &repeating, NULL);
  errno = 0;
  int got = wait();
  const char *error = got < 0 ? error_name(errno) : "-";
  setitimer(ITIMER_REAL, &off, NULL);
  printf("%s: %d %s handled=%d\n", what, got, error, handled > 0);
  fflush(stdout);
  block_signals();
}

int main(void) {
  int idle[2], ready[2];
  if (pipe(idle) || pipe(ready) || write(ready[1], "x", 1) != 1) return 1;
  idle_fd = idle[0];
  ready_fd = ready[0];
  // SA_RESTART never restarts either call.
  struct sigaction action = {.sa_handler = on_signal, .sa_flags = SA_RESTART};
  if (sigaction(SIGUSR1, &action, NULL) || sigaction(SIGALRM, &action, NULL)) return 2;
  block_signals();
  run("ppoll", ppoll_wait);
  run("pselect", pselect_wait);

  int closed = dup(idle_fd);
  close(closed);
  raise(SIGUSR1);
  const sigset_t same = set_of(SIGUSR1);
  name = "pselect";
  wait_on = pselect_wait;
  report("closed fd", closed, NULL, &same);
  drain();

  until_signal("poll on nothing", poll_nothing);
  until_signal("ppoll on nothing", ppoll_nothing);
  until_signal("poll on negative fds", poll_negative);
  until_signal("ppoll past 64 bits", ppoll_long);
  until_signal("pselect past 64 bits", pselect_long);
  until_signal("select past 64 bits", select_long);
  until_signal("select with a second of microseconds", select_microseconds);
  return 0;
}

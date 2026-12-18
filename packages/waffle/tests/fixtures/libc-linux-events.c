// Differential Linux-parity fixture for eventfd(2), timerfd_*(2), signalfd(2),
// epoll_*(2) (including epoll_pwait, epoll_pwait2, EPOLLET, EPOLLONESHOT,
// nested epoll, EPOLLRDHUP), and poll(2)/ppoll(2) POLLRDHUP.
// Compiled natively on Linux and against Waffle's wasi-libc (single-threaded
// and threaded); all builds must produce fixtures/libc-linux-events.expected.
#define _GNU_SOURCE
#define _WASI_EMULATED_MMAN
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/mman.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/timerfd.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "libc-fixture.h"

extern char **environ;

static volatile sig_atomic_t usr1_handled = 0;

static void on_usr1(int sig) {
  if (sig == SIGUSR1)
    usr1_handled = 1;
}

static int run_child_mode(int argc, char **argv) {
  if (argc >= 2 && strcmp(argv[1], "--exit") == 0)
    return 0;
  if (argc >= 3 && strcmp(argv[1], "--wake-efd") == 0) {
    int fd = atoi(argv[2]);
    uint64_t val = 42;
    check(write(fd, &val, sizeof val) == (ssize_t)sizeof val, "child write efd");
    check(close(fd) == 0, "child close efd");
    return 0;
  }
  return -1;
}

static void test_eventfd_basic_and_semaphore(void) {
  int efd = eventfd(5, EFD_CLOEXEC | EFD_NONBLOCK);
  check(efd >= 0, "eventfd create");
  check(fcntl(efd, F_GETFD) == FD_CLOEXEC, "efd cloexec");
  check((fcntl(efd, F_GETFL) & O_NONBLOCK) != 0, "efd nonblock");

  // Short read/write buffers -> EINVAL.
  uint32_t small = 0;
  errno = 0;
  check(read(efd, &small, sizeof small) == -1 && errno == EINVAL,
        "efd short read EINVAL");
  errno = 0;
  check(write(efd, &small, sizeof small) == -1 && errno == EINVAL,
        "efd short write EINVAL");

  // 0xffffffffffffffff -> EINVAL.
  uint64_t max_u64 = UINT64_MAX;
  errno = 0;
  check(write(efd, &max_u64, sizeof max_u64) == -1 && errno == EINVAL,
        "efd max u64 EINVAL");

  // Read initial value 5, then EAGAIN.
  eventfd_t val = 0;
  check(eventfd_read(efd, &val) == 0 && val == 5, "efd read init");
  errno = 0;
  check(eventfd_read(efd, &val) == -1 && errno == EAGAIN, "efd empty EAGAIN");

  // Write 0xfffffffffffffffe, next write of 1 overflows -> EAGAIN.
  uint64_t near_max = UINT64_MAX - 1;
  check(eventfd_write(efd, near_max) == 0, "efd write near_max");
  errno = 0;
  check(eventfd_write(efd, 1) == -1 && errno == EAGAIN, "efd overflow EAGAIN");
  check(eventfd_read(efd, &val) == 0 && val == near_max, "efd read near_max");
  check(close(efd) == 0, "close efd");

  // EFD_SEMAPHORE decrements by 1 per read.
  int sem = eventfd(3, EFD_SEMAPHORE | EFD_CLOEXEC | EFD_NONBLOCK);
  check(sem >= 0, "efd semaphore");
  for (int i = 0; i < 3; i++) {
    val = 0;
    check(eventfd_read(sem, &val) == 0 && val == 1, "sem read 1");
  }
  errno = 0;
  check(eventfd_read(sem, &val) == -1 && errno == EAGAIN, "sem empty EAGAIN");
  check(close(sem) == 0, "close sem");
  say("eventfd: basic=ok overflow=EAGAIN semaphore=1,1,1,EAGAIN\n");
}

static void test_eventfd_blocking_and_signalfd_sigchld(const char *self_path) {
  // Block SIGCHLD before spawning so signalfd deterministically observes it.
  sigset_t chld_mask, old_mask;
  check(sigemptyset(&chld_mask) == 0, "sigemptyset chld");
  check(sigaddset(&chld_mask, SIGCHLD) == 0, "sigaddset chld");
  check(sigprocmask(SIG_BLOCK, &chld_mask, &old_mask) == 0, "block SIGCHLD");

  int sfd = signalfd(-1, &chld_mask, SFD_CLOEXEC | SFD_NONBLOCK);
  check(sfd >= 0, "signalfd chld");

  // Blocking eventfd (no EFD_CLOEXEC, no EFD_NONBLOCK) inherited by child.
  int efd = eventfd(0, 0);
  check(efd >= 0, "blocking efd");
  check(fcntl(efd, F_GETFD) == 0, "blocking efd inheritable");

  char fd_arg[16];
  snprintf(fd_arg, sizeof fd_arg, "%d", efd);
  char *argv[] = {(char *)self_path, (char *)"--wake-efd", fd_arg, NULL};
  pid_t child = -1;
  check(posix_spawn(&child, self_path, NULL, NULL, argv, environ) == 0,
        "posix_spawn wake child");
  check(child > 0, "child pid > 0");

  // Blocking read waits for the spawned child to write 42.
  uint64_t val = 0;
  ssize_t n = -1;
  do {
    n = read(efd, &val, sizeof val);
  } while (n == -1 && errno == EINTR);
  check(n == (ssize_t)sizeof val && val == 42, "blocking efd wake 42");
  check(close(efd) == 0, "close blocking efd");

  // Wait for child exit notification via signalfd and verify ssi_signo & ssi_pid.
  struct pollfd pfd = {.fd = sfd, .events = POLLIN, .revents = 0};
  int pr = -1;
  do {
    pr = poll(&pfd, 1, 5000);
  } while (pr == -1 && errno == EINTR);
  check(pr == 1 && (pfd.revents & POLLIN) != 0, "poll signalfd chld");

  struct signalfd_siginfo si;
  memset(&si, 0, sizeof si);
  check(read(sfd, &si, sizeof si) == (ssize_t)sizeof si, "read signalfd chld");
  check(si.ssi_signo == (uint32_t)SIGCHLD && si.ssi_pid == (uint32_t)child,
        "signalfd SIGCHLD pid match");

  int status = 0;
  check(waitpid(child, &status, 0) == child, "waitpid child");
  check(WIFEXITED(status) && WEXITSTATUS(status) == 0, "child exit 0");
  check(close(sfd) == 0, "close signalfd chld");
  check(sigprocmask(SIG_SETMASK, &old_mask, NULL) == 0, "restore mask chld");
  say("eventfd-blocking-wake: val=%llu sigchld_pid_match=1\n",
      (unsigned long long)val);
}

static void test_timerfd(void) {
  clockid_t clocks[3] = {CLOCK_MONOTONIC, CLOCK_REALTIME, CLOCK_BOOTTIME};
  for (int i = 0; i < 3; i++) {
    struct timespec now = {0, 0};
    struct timespec res = {0, 0};
    check(clock_gettime(clocks[i], &now) == 0, "clock_gettime");
    check(clock_getres(clocks[i], &res) == 0, "clock_getres");
    check(res.tv_sec >= 0 && res.tv_nsec >= 0, "clock_getres non-negative");
    int tfd = timerfd_create(clocks[i], TFD_CLOEXEC | TFD_NONBLOCK);
    check(tfd >= 0, "timerfd_create clock");
    check(fcntl(tfd, F_GETFD) == FD_CLOEXEC, "tfd cloexec");
    check((fcntl(tfd, F_GETFL) & O_NONBLOCK) != 0, "tfd nonblock");
    check(close(tfd) == 0, "close tfd clock");
  }

  // Invalid flags -> EINVAL.
  errno = 0;
  check(timerfd_create(CLOCK_MONOTONIC, 0x123456) == -1 && errno == EINVAL,
        "tfd bad flags EINVAL");

  int tfd = timerfd_create(CLOCK_MONOTONIC, TFD_CLOEXEC | TFD_NONBLOCK);
  check(tfd >= 0, "tfd mono");

  // Write and short read -> EINVAL.
  uint64_t dummy = 1;
  uint32_t small = 0;
  errno = 0;
  check(write(tfd, &dummy, sizeof dummy) == -1 && errno == EINVAL,
        "tfd write EINVAL");
  errno = 0;
  check(read(tfd, &small, sizeof small) == -1 && errno == EINVAL,
        "tfd short read EINVAL");

  // Invalid settime flags / tv_nsec -> EINVAL.
  struct itimerspec bad = {.it_interval = {0, 0}, .it_value = {0, 1000000000L}};
  errno = 0;
  check(timerfd_settime(tfd, 0, &bad, NULL) == -1 && errno == EINVAL,
        "tfd bad nsec EINVAL");
  struct itimerspec valid_rel = {.it_interval = {0, 0}, .it_value = {0, 5000000L}};
  errno = 0;
  check(timerfd_settime(tfd, 0x123456, &valid_rel, NULL) == -1 &&
            errno == EINVAL,
        "tfd bad settime flags EINVAL");

  // Relative one-shot (5ms).
  struct itimerspec old_val = {.it_interval = {9, 9}, .it_value = {9, 9}};
  check(timerfd_settime(tfd, 0, &valid_rel, &old_val) == 0, "tfd arm rel");
  check(old_val.it_value.tv_sec == 0 && old_val.it_value.tv_nsec == 0,
        "tfd old disarmed");
  struct itimerspec curr = {0};
  check(timerfd_gettime(tfd, &curr) == 0, "tfd gettime armed");
  check(curr.it_interval.tv_sec == 0 && curr.it_interval.tv_nsec == 0,
        "tfd oneshot interval 0");

  struct pollfd pfd = {.fd = tfd, .events = POLLIN, .revents = 0};
  check(poll(&pfd, 1, 5000) == 1 && (pfd.revents & POLLIN) != 0, "tfd poll rel");
  uint64_t ticks = 0;
  check(read(tfd, &ticks, sizeof ticks) == (ssize_t)sizeof ticks && ticks >= 1,
        "tfd read rel");
  check(timerfd_gettime(tfd, &curr) == 0 && curr.it_value.tv_sec == 0 &&
            curr.it_value.tv_nsec == 0,
        "tfd disarmed after oneshot");
  errno = 0;
  check(read(tfd, &ticks, sizeof ticks) == -1 && errno == EAGAIN,
        "tfd empty EAGAIN");

  // TFD_TIMER_ABSTIME (CLOCK_MONOTONIC + 5ms).
  struct timespec now = {0, 0};
  check(clock_gettime(CLOCK_MONOTONIC, &now) == 0, "clock_gettime mono");
  now.tv_nsec += 5000000L;
  if (now.tv_nsec >= 1000000000L) {
    now.tv_sec += 1;
    now.tv_nsec -= 1000000000L;
  }
  struct itimerspec abs_spec = {.it_interval = {0, 0}, .it_value = now};
  check(timerfd_settime(tfd, TFD_TIMER_ABSTIME, &abs_spec, NULL) == 0,
        "tfd arm abs");
  pfd.revents = 0;
  check(poll(&pfd, 1, 5000) == 1 && (pfd.revents & POLLIN) != 0, "tfd poll abs");
  ticks = 0;
  check(read(tfd, &ticks, sizeof ticks) == (ssize_t)sizeof ticks && ticks >= 1,
        "tfd read abs");

  // Periodic interval (5ms initial, 5ms period), two expirations, then disarm.
  struct itimerspec periodic = {.it_interval = {0, 5000000L},
                                .it_value = {0, 5000000L}};
  check(timerfd_settime(tfd, 0, &periodic, NULL) == 0, "tfd arm periodic");
  for (int i = 0; i < 2; i++) {
    pfd.revents = 0;
    check(poll(&pfd, 1, 5000) == 1 && (pfd.revents & POLLIN) != 0,
          "tfd poll periodic");
    ticks = 0;
    check(read(tfd, &ticks, sizeof ticks) == (ssize_t)sizeof ticks &&
              ticks >= 1,
          "tfd read periodic");
  }
  struct itimerspec disarm = {0};
  check(timerfd_settime(tfd, 0, &disarm, &old_val) == 0, "tfd disarm");
  check(old_val.it_interval.tv_nsec == 5000000L, "tfd old periodic interval");
  check(timerfd_gettime(tfd, &curr) == 0 && curr.it_value.tv_sec == 0 &&
            curr.it_value.tv_nsec == 0,
        "tfd curr disarmed");
  errno = 0;
  check(read(tfd, &ticks, sizeof ticks) == -1 && errno == EAGAIN,
        "tfd disarmed EAGAIN");
  check(close(tfd) == 0, "close tfd");
  say("timerfd: clocks=3 oneshot=ok abstime=ok periodic=2 disarm=EAGAIN\n");
}

static void test_signalfd_basic_and_mask_update(void) {
  _Static_assert(sizeof(struct signalfd_siginfo) == 128,
                 "signalfd_siginfo must be 128 bytes");
  sigset_t both, m1, m2, old_mask;
  check(sigemptyset(&both) == 0 && sigaddset(&both, SIGUSR1) == 0 &&
            sigaddset(&both, SIGUSR2) == 0,
        "sigset both");
  check(sigemptyset(&m1) == 0 && sigaddset(&m1, SIGUSR1) == 0, "sigset m1");
  check(sigemptyset(&m2) == 0 && sigaddset(&m2, SIGUSR2) == 0, "sigset m2");
  check(sigprocmask(SIG_BLOCK, &both, &old_mask) == 0, "block usr1+usr2");

  int sfd = signalfd(-1, &m1, SFD_CLOEXEC | SFD_NONBLOCK);
  check(sfd >= 0, "signalfd create");
  check(fcntl(sfd, F_GETFD) == FD_CLOEXEC, "sfd cloexec");
  check((fcntl(sfd, F_GETFL) & O_NONBLOCK) != 0, "sfd nonblock");

  struct signalfd_siginfo si;
  errno = 0;
  check(read(sfd, &si, sizeof si) == -1 && errno == EAGAIN, "sfd empty EAGAIN");

  check(raise(SIGUSR1) == 0, "raise SIGUSR1");
  memset(&si, 0, sizeof si);
  check(read(sfd, &si, sizeof si) == (ssize_t)sizeof si, "sfd read SIGUSR1");
  check(si.ssi_signo == (uint32_t)SIGUSR1, "ssi_signo == SIGUSR1");
  errno = 0;
  check(read(sfd, &si, sizeof si) == -1 && errno == EAGAIN,
        "sfd empty after usr1");

  // Update mask in place to SIGUSR2.
  check(signalfd(sfd, &m2, 0) == sfd, "signalfd update mask");
  check(raise(SIGUSR2) == 0, "raise SIGUSR2");
  memset(&si, 0, sizeof si);
  check(read(sfd, &si, sizeof si) == (ssize_t)sizeof si, "sfd read SIGUSR2");
  check(si.ssi_signo == (uint32_t)SIGUSR2, "ssi_signo == SIGUSR2");
  errno = 0;
  check(read(sfd, &si, sizeof si) == -1 && errno == EAGAIN,
        "sfd empty after usr2");

  check(close(sfd) == 0, "close sfd");
  check(sigprocmask(SIG_SETMASK, &old_mask, NULL) == 0, "restore usr1+usr2");
  say("signalfd: size=128 usr1=ok mask_update_usr2=ok empty=EAGAIN\n");
}

static void test_epoll_validation_and_nesting(void) {
  errno = 0;
  check(epoll_create(0) == -1 && errno == EINVAL, "epoll_create(0) EINVAL");
  int ep0 = epoll_create(1);
  check(ep0 >= 0, "epoll_create(1)");
  check(close(ep0) == 0, "close ep0");

  int ep = epoll_create1(EPOLL_CLOEXEC);
  check(ep >= 0 && fcntl(ep, F_GETFD) == FD_CLOEXEC, "epoll_create1 cloexec");

  struct epoll_event ev = {.events = EPOLLIN, .data.u64 = 1};

  // EPERM on memfd (regular file).
  int mfd = memfd_create("ep-test", MFD_CLOEXEC);
  check(mfd >= 0, "memfd for epoll");
  errno = 0;
  check(epoll_ctl(ep, EPOLL_CTL_ADD, mfd, &ev) == -1 && errno == EPERM,
        "epoll_ctl memfd EPERM");
  check(close(mfd) == 0, "close memfd");

  // EINVAL on self-add and bad op.
  errno = 0;
  check(epoll_ctl(ep, EPOLL_CTL_ADD, ep, &ev) == -1 && errno == EINVAL,
        "epoll_ctl self EINVAL");
  int efd = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
  check(efd >= 0, "efd for validation");
  errno = 0;
  check(epoll_ctl(ep, 99, efd, &ev) == -1 && errno == EINVAL,
        "epoll_ctl bad op EINVAL");

  // ENOENT on MOD/DEL of absent fd.
  errno = 0;
  check(epoll_ctl(ep, EPOLL_CTL_MOD, efd, &ev) == -1 && errno == ENOENT,
        "epoll_ctl MOD absent ENOENT");
  errno = 0;
  check(epoll_ctl(ep, EPOLL_CTL_DEL, efd, NULL) == -1 && errno == ENOENT,
        "epoll_ctl DEL absent ENOENT");

  // ADD + duplicate EEXIST.
  check(epoll_ctl(ep, EPOLL_CTL_ADD, efd, &ev) == 0, "epoll_ctl ADD efd");
  errno = 0;
  check(epoll_ctl(ep, EPOLL_CTL_ADD, efd, &ev) == -1 && errno == EEXIST,
        "epoll_ctl dup EEXIST");

  // EPOLLEXCLUSIVE validation: EINVAL on MOD, EINVAL with EPOLLONESHOT,
  // EINVAL on nested epoll.
  struct epoll_event excl = {.events = EPOLLIN | EPOLLEXCLUSIVE, .data.u64 = 2};
  errno = 0;
  check(epoll_ctl(ep, EPOLL_CTL_MOD, efd, &excl) == -1 && errno == EINVAL,
        "EPOLLEXCLUSIVE on MOD EINVAL");
  check(epoll_ctl(ep, EPOLL_CTL_DEL, efd, NULL) == 0, "epoll_ctl DEL efd");
  struct epoll_event excl_oneshot = {
      .events = EPOLLIN | EPOLLEXCLUSIVE | EPOLLONESHOT, .data.u64 = 3};
  errno = 0;
  check(epoll_ctl(ep, EPOLL_CTL_ADD, efd, &excl_oneshot) == -1 &&
            errno == EINVAL,
        "EPOLLEXCLUSIVE|EPOLLONESHOT EINVAL");

  // Cycle check (ep -> ep_b -> ep => ELOOP) + nested EPOLLEXCLUSIVE -> EINVAL.
  int ep_b = epoll_create1(EPOLL_CLOEXEC);
  check(ep_b >= 0, "ep_b");
  errno = 0;
  check(epoll_ctl(ep, EPOLL_CTL_ADD, ep_b, &excl) == -1 && errno == EINVAL,
        "EPOLLEXCLUSIVE on nested epoll EINVAL");
  check(epoll_ctl(ep, EPOLL_CTL_ADD, ep_b, &ev) == 0, "ep -> ep_b");
  errno = 0;
  check(epoll_ctl(ep_b, EPOLL_CTL_ADD, ep, &ev) == -1 && errno == ELOOP,
        "cycle ELOOP");
  check(close(ep_b) == 0 && close(ep) == 0, "close cycle epolls");

  // Depth check: 5 nested instances (4 edges) succeed; 6th fails with ELOOP.
  int chain[6];
  for (int i = 0; i < 6; i++) {
    chain[i] = epoll_create1(EPOLL_CLOEXEC);
    check(chain[i] >= 0, "chain epoll");
  }
  for (int i = 0; i < 4; i++) {
    check(epoll_ctl(chain[i], EPOLL_CTL_ADD, chain[i + 1], &ev) == 0,
          "chain depth <= 4");
  }
  errno = 0;
  check(epoll_ctl(chain[4], EPOLL_CTL_ADD, chain[5], &ev) == -1 &&
            errno == ELOOP,
        "chain depth 5 ELOOP");
  for (int i = 0; i < 6; i++)
    check(close(chain[i]) == 0, "close chain");

  check(close(efd) == 0, "close efd");
  say("epoll-validation: eperm=1 einval=1 eexist=1 enoent=1 eloop_cycle=1 "
      "eloop_depth5=1\n");
}

static void test_epoll_et_oneshot_nested_and_pwait(void) {
  // 1. EPOLLET with EFD_SEMAPHORE: count=2 -> read(1) does NOT retrigger;
  //    write(1) DOES retrigger.
  int ep = epoll_create1(EPOLL_CLOEXEC);
  int sem = eventfd(2, EFD_SEMAPHORE | EFD_CLOEXEC | EFD_NONBLOCK);
  check(ep >= 0 && sem >= 0, "ep + sem");
  struct epoll_event ev = {.events = EPOLLIN | EPOLLET, .data.u64 = 0xfeedULL};
  check(epoll_ctl(ep, EPOLL_CTL_ADD, sem, &ev) == 0, "add sem ET");
  struct epoll_event out[4];
  check(epoll_wait(ep, out, 4, 0) == 1 && out[0].data.u64 == 0xfeedULL &&
            (out[0].events & EPOLLIN) != 0,
        "sem ET first");
  eventfd_t val = 0;
  check(eventfd_read(sem, &val) == 0 && val == 1, "sem read 1 of 2");
  check(epoll_wait(ep, out, 4, 0) == 0, "sem ET no retrigger after read(1)");
  check(eventfd_write(sem, 1) == 0, "sem write 1");
  check(epoll_wait(ep, out, 4, 0) == 1 && out[0].data.u64 == 0xfeedULL,
        "sem ET retrigger after write(1)");
  check(close(sem) == 0 && close(ep) == 0, "close sem ET");
  say("epoll-et-semaphore: first=1 after_read1=0 after_write1=1\n");

  // 2. EPOLLONESHOT: disarmed even skips implicit EPOLLHUP until MOD rearms.
  int p[2] = {-1, -1};
  check(pipe2(p, O_CLOEXEC) == 0, "pipe oneshot");
  ep = epoll_create1(EPOLL_CLOEXEC);
  check(ep >= 0, "ep oneshot");
  struct epoll_event os_ev = {.events = EPOLLIN | EPOLLONESHOT, .data.u64 = 77};
  check(epoll_ctl(ep, EPOLL_CTL_ADD, p[0], &os_ev) == 0, "add oneshot");
  check(write(p[1], "a", 1) == 1, "write pipe oneshot");
  check(epoll_wait(ep, out, 4, 0) == 1 && out[0].data.u64 == 77,
        "oneshot fire 1");
  check(close(p[1]) == 0, "close pipe writer");
  check(epoll_wait(ep, out, 4, 0) == 0, "oneshot disarmed skips HUP");
  check(epoll_ctl(ep, EPOLL_CTL_MOD, p[0], &os_ev) == 0, "oneshot rearm");
  check(epoll_wait(ep, out, 4, 0) == 1 &&
            (out[0].events & (EPOLLIN | EPOLLHUP)) == (EPOLLIN | EPOLLHUP),
        "oneshot rearmed sees IN|HUP");
  check(close(p[0]) == 0 && close(ep) == 0, "close oneshot");
  say("epoll-oneshot: disarmed_skips_hup=1 rearmed_in_hup=1\n");

  // 3. Nested epoll + non-consuming poll(inner_ep) preserves EPOLLET.
  int outer = epoll_create1(EPOLL_CLOEXEC);
  int inner = epoll_create1(EPOLL_CLOEXEC);
  int efd = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
  check(outer >= 0 && inner >= 0 && efd >= 0, "nested fds");
  struct epoll_event inner_ev = {.events = EPOLLIN | EPOLLET, .data.u64 = 101};
  struct epoll_event outer_ev = {.events = EPOLLIN, .data.u64 = 202};
  check(epoll_ctl(inner, EPOLL_CTL_ADD, efd, &inner_ev) == 0, "inner add efd");
  check(epoll_ctl(outer, EPOLL_CTL_ADD, inner, &outer_ev) == 0,
        "outer add inner");
  check(eventfd_write(efd, 1) == 0, "write nested efd");
  struct pollfd inner_pfd = {.fd = inner, .events = POLLIN, .revents = 0};
  check(poll(&inner_pfd, 1, 0) == 1 && (inner_pfd.revents & POLLIN) != 0,
        "poll inner non-consuming");
  check(epoll_wait(outer, out, 4, 0) == 1 && out[0].data.u64 == 202,
        "outer sees inner");
  check(epoll_wait(inner, out, 4, 0) == 1 && out[0].data.u64 == 101,
        "inner ET preserved after poll");
  check(close(outer) == 0 && close(inner) == 0 && close(efd) == 0,
        "close nested");
  say("epoll-nested: poll_nonconsuming=1 outer=1 inner_et_preserved=1\n");

  // 4. epoll_pwait atomic temporary sigmask + epoll_pwait2 sub-ms timeout.
  ep = epoll_create1(EPOLL_CLOEXEC);
  check(ep >= 0, "ep pwait");
  struct sigaction sa, old_sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_usr1;
  check(sigemptyset(&sa.sa_mask) == 0, "sa_mask");
  check(sigaction(SIGUSR1, &sa, &old_sa) == 0, "sigaction usr1");

  sigset_t blk, unblk, cur_mask, orig_mask;
  check(sigemptyset(&blk) == 0 && sigaddset(&blk, SIGUSR1) == 0, "blk set");
  check(sigprocmask(SIG_BLOCK, &blk, &orig_mask) == 0, "block usr1");
  unblk = orig_mask;
  check(sigdelset(&unblk, SIGUSR1) == 0, "unblk set");
  usr1_handled = 0;
  check(raise(SIGUSR1) == 0, "raise blocked usr1");
  check(usr1_handled == 0, "usr1 still blocked");

  errno = 0;
  check(epoll_pwait(ep, out, 4, 1000, &unblk) == -1 && errno == EINTR,
        "epoll_pwait EINTR");
  check(usr1_handled == 1, "usr1 handler ran during epoll_pwait");
  check(sigprocmask(SIG_SETMASK, NULL, &cur_mask) == 0 &&
            sigismember(&cur_mask, SIGUSR1) == 1,
        "usr1 mask restored");

  struct timespec subms = {.tv_sec = 0, .tv_nsec = 200000L};
  check(epoll_pwait2(ep, out, 4, &subms, NULL) == 0, "epoll_pwait2 subms idle");
  struct timespec bad_ts = {.tv_sec = 0, .tv_nsec = -1};
  errno = 0;
  check(epoll_pwait2(ep, out, 4, &bad_ts, NULL) == -1 && errno == EINVAL,
        "epoll_pwait2 bad ts EINVAL");

  check(sigprocmask(SIG_SETMASK, &orig_mask, NULL) == 0, "restore orig mask");
  check(sigaction(SIGUSR1, &old_sa, NULL) == 0, "restore sigaction");
  check(close(ep) == 0, "close ep pwait");
  say("epoll-pwait: eintr=1 handled=1 mask_restored=1 pwait2_subms=0\n");
}

static void test_epoll_and_poll_rdhup(void) {
  // 1. epoll EPOLLRDHUP on peer shutdown(SHUT_WR) and local shutdown(SHUT_RD).
  int s1[2] = {-1, -1};
  check(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, s1) == 0, "s1 pair");
  int ep = epoll_create1(EPOLL_CLOEXEC);
  check(ep >= 0, "ep rdhup");
  struct epoll_event ev = {.events = EPOLLIN | EPOLLRDHUP, .data.u64 = 1};
  check(epoll_ctl(ep, EPOLL_CTL_ADD, s1[0], &ev) == 0, "ep add s1[0]");
  struct epoll_event out[2];
  check(epoll_wait(ep, out, 2, 0) == 0, "s1 quiet before shut");
  check(shutdown(s1[1], SHUT_WR) == 0, "s1 peer SHUT_WR");
  check(epoll_wait(ep, out, 2, 1000) == 1 &&
            (out[0].events & (EPOLLIN | EPOLLRDHUP)) == (EPOLLIN | EPOLLRDHUP),
        "epoll peer SHUT_WR IN|RDHUP");
  check(close(s1[0]) == 0 && close(s1[1]) == 0, "close s1");

  int s2[2] = {-1, -1};
  check(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, s2) == 0, "s2 pair");
  struct epoll_event ev2 = {.events = EPOLLRDHUP, .data.u64 = 2};
  check(epoll_ctl(ep, EPOLL_CTL_ADD, s2[0], &ev2) == 0, "ep add s2[0]");
  check(shutdown(s2[0], SHUT_RD) == 0, "s2 local SHUT_RD");
  check(epoll_wait(ep, out, 2, 1000) == 1 &&
            (out[0].events & EPOLLRDHUP) != 0,
        "epoll local SHUT_RD RDHUP");
  check(close(s2[0]) == 0 && close(s2[1]) == 0 && close(ep) == 0, "close s2");
  say("epoll-rdhup: peer_shut_wr=1 local_shut_rd=1\n");

  // 2. poll/ppoll POLLRDHUP cases (a)-(e).
  int p1[2] = {-1, -1};
  check(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, p1) == 0, "p1 pair");
  check(shutdown(p1[1], SHUT_WR) == 0, "p1 peer SHUT_WR");

  // (a) Triple mask POLLIN | POLLOUT | POLLRDHUP with finite timeout.
  struct pollfd pfd = {.fd = p1[0], .events = POLLIN | POLLOUT | POLLRDHUP};
  check(poll(&pfd, 1, 100) == 1, "poll triple count");
  check(pfd.revents == (POLLIN | POLLOUT | POLLRDHUP), "poll triple revents");

  // (b) POLLOUT | POLLRDHUP via ppoll.
  pfd.events = POLLOUT | POLLRDHUP;
  pfd.revents = 0;
  struct timespec ts = {.tv_sec = 0, .tv_nsec = 100000000L};
  check(ppoll(&pfd, 1, &ts, NULL) == 1, "ppoll out+rdhup count");
  check(pfd.revents == (POLLOUT | POLLRDHUP), "ppoll out+rdhup revents");

  // (d) Full close: peer closes and local shuts write -> POLLIN|POLLHUP|POLLRDHUP.
  check(shutdown(p1[0], SHUT_WR) == 0, "p1 local SHUT_WR");
  check(close(p1[1]) == 0, "p1 peer close");
  pfd.events = POLLIN | POLLRDHUP;
  pfd.revents = 0;
  check(poll(&pfd, 1, 100) == 1, "poll full close count");
  check(pfd.revents == (POLLIN | POLLHUP | POLLRDHUP),
        "poll full close IN|HUP|RDHUP");
  check(close(p1[0]) == 0, "close p1[0]");

  // (c) POLLRDHUP-only with unread bytes queued before peer FIN.
  int p2[2] = {-1, -1};
  check(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, p2) == 0, "p2 pair");
  check(send(p2[1], "abc", 3, 0) == 3, "p2 send unread");
  check(shutdown(p2[1], SHUT_WR) == 0, "p2 peer SHUT_WR");
  pfd.fd = p2[0];
  pfd.events = POLLRDHUP;
  pfd.revents = 0;
  check(poll(&pfd, 1, 100) == 1 && pfd.revents == POLLRDHUP,
        "poll rdhup-only with unread bytes");
  char unread[4] = {0};
  check(recv(p2[0], unread, 3, 0) == 3 && strcmp(unread, "abc") == 0,
        "unread bytes intact");
  check(close(p2[0]) == 0 && close(p2[1]) == 0, "close p2");

  // (e) Connected AF_INET SOCK_DGRAM socket never reports POLLRDHUP.
  int dg0 = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
  int dg1 = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
  check(dg0 >= 0 && dg1 >= 0, "dg sockets");
  struct sockaddr_in lo;
  memset(&lo, 0, sizeof lo);
  lo.sin_family = AF_INET;
  lo.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  lo.sin_port = 0;
  check(bind(dg0, (struct sockaddr *)&lo, sizeof lo) == 0, "dg0 bind");
  socklen_t lo_len = sizeof lo;
  check(getsockname(dg0, (struct sockaddr *)&lo, &lo_len) == 0,
        "dg0 getsockname");
  check(connect(dg1, (struct sockaddr *)&lo, sizeof lo) == 0, "dg1 connect");
  pfd.fd = dg0;
  pfd.events = POLLRDHUP;
  pfd.revents = 0;
  check(poll(&pfd, 1, 0) == 0 && pfd.revents == 0, "dg0 open no rdhup");
  check(shutdown(dg1, SHUT_WR) == 0, "dg1 SHUT_WR");
  pfd.revents = 0;
  check(poll(&pfd, 1, 0) == 0 && (pfd.revents & POLLRDHUP) == 0,
        "dg0 shut_wr no rdhup");
  check(close(dg1) == 0, "close dg1");
  pfd.revents = 0;
  check(poll(&pfd, 1, 0) == 0 && (pfd.revents & POLLRDHUP) == 0,
        "dg0 close no rdhup");
  check(close(dg0) == 0, "close dg0");
  say("poll-rdhup: triple=1 out_rdhup=1 unread_fin=1 full_close=1 dgram=0\n");
}

// What poll and epoll both report of a read end: readable, hung up, both or neither.
static const char *pipe_state(int fd) {
  struct pollfd entry = {.fd = fd, .events = POLLIN};
  check(poll(&entry, 1, 0) >= 0, "poll read end");
  int ep = epoll_create1(0);
  check(ep >= 0, "epoll_create1 hangup");
  struct epoll_event watch = {.events = EPOLLIN}, event = {0};
  check(epoll_ctl(ep, EPOLL_CTL_ADD, fd, &watch) == 0, "epoll_ctl read end");
  check(epoll_wait(ep, &event, 1, 0) >= 0, "epoll_wait read end");
  check(close(ep) == 0, "close hangup epoll");
  int in = (entry.revents & POLLIN) != 0, hup = (entry.revents & POLLHUP) != 0;
  if (in != ((event.events & EPOLLIN) != 0) || hup != ((event.events & EPOLLHUP) != 0))
    return "poll and epoll differ";
  static const char *const states[] = {"none", "in", "hup", "in+hup"};
  return states[in + 2 * hup];
}

static void report_hangup(const char *name, int reader, int writer) {
  char bytes[2];
  const char *empty = pipe_state(reader);
  check(write(writer, "four", 4) == 4, "write four bytes");
  const char *open_writer = pipe_state(reader);
  check(close(writer) == 0, "close last writer");
  const char *closed_writer = pipe_state(reader);
  check(read(reader, bytes, sizeof bytes) == 2, "read two bytes");
  const char *two_left = pipe_state(reader);
  check(read(reader, bytes, sizeof bytes) == 2, "read the last two bytes");
  const char *drained = pipe_state(reader);
  check(read(reader, bytes, sizeof bytes) == 0, "end of file");
  check(close(reader) == 0, "close reader");
  say("hangup %s: empty=%s written=%s closed=%s two_left=%s drained=%s\n", name, empty, open_writer,
      closed_writer, two_left, drained);
}

// A pipe hangs up with its last writer, not once it is read empty. Waffle serves a pipe that a
// second process held for reading, and a FIFO that was opened again, through another path.
static void test_hangup_beside_unread_bytes(const char *self_path) {
  int ends[2];
  check(pipe(ends) == 0, "pipe");
  report_hangup("pipe", ends[0], ends[1]);

  check(pipe(ends) == 0, "inherited pipe");
  char *argv[] = {(char *)self_path, (char *)"--exit", NULL};
  pid_t child;
  int status;
  check(posix_spawn(&child, self_path, NULL, NULL, argv, environ) == 0, "posix_spawn reader");
  check(waitpid(child, &status, 0) == child && status == 0, "reap reader");
  report_hangup("pipe-inherited", ends[0], ends[1]);

  const char *path = "hangup-fifo";
  for (int again = 0; again < 2; again++) {
    unlink(path);
    check(mkfifo(path, 0600) == 0, "mkfifo");
    int reader = open(path, O_RDONLY | O_NONBLOCK);
    int writer = open(path, O_WRONLY);
    check(reader >= 0 && writer >= 0, "open FIFO");
    if (again)
      check(close(reader) == 0, "close first reader");
    if (again)
      reader = open(path, O_RDONLY);
    check(fcntl(reader, F_SETFL, 0) == 0, "blocking reader");
    report_hangup(again ? "fifo-reopened" : "fifo", reader, writer);
    check(unlink(path) == 0, "unlink FIFO");
  }
}

int main(int argc, char **argv) {
  int child_rc = run_child_mode(argc, argv);
  if (child_rc >= 0)
    return child_rc;

  test_eventfd_basic_and_semaphore();
  test_eventfd_blocking_and_signalfd_sigchld(argv[0]);
  test_timerfd();
  test_signalfd_basic_and_mask_update();
  test_epoll_validation_and_nesting();
  test_epoll_et_oneshot_nested_and_pwait();
  test_epoll_and_poll_rdhup();
  test_hangup_beside_unread_bytes(argv[0]);
  return 0;
}

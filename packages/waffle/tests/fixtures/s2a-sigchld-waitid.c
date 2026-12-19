// S2a SIGCHLD, zero-window auto-reap, startup receipt, and canonical waitid conformance fixture.
// Built identically natively on Linux (the oracle) and for Waffle against pinned wasi-libc
// (waffle-v0.3.0) with waffle-process.o.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pty.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;
static const char *self_path;

static void print_pass(const char *label) {
  fputs(label, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

#define CHECK(cond)                                                                                \
  do {                                                                                             \
    if (!(cond)) {                                                                                 \
      fprintf(stderr, "s2a check failed at line %d: %s (errno=%d %s)\n", __LINE__, #cond, errno,   \
              strerror(errno));                                                                    \
      fflush(stderr);                                                                              \
      _exit(2);                                                                                    \
    }                                                                                              \
  } while (0)

static void set_cloexec(int fd) {
  CHECK(fcntl(fd, F_SETFD, FD_CLOEXEC) == 0);
}

static void sleep_ms(long ms) {
  struct timespec ts = {ms / 1000, (ms % 1000) * 1000000L};
  nanosleep(&ts, NULL);
}

static void write_byte(int fd, char c) {
  ssize_t n;
  do {
    n = write(fd, &c, 1);
  } while (n < 0 && errno == EINTR);
  CHECK(n == 1);
}

static void read_byte(int fd, char expected) {
  char c = 0;
  ssize_t n;
  do {
    n = read(fd, &c, 1);
  } while (n < 0 && errno == EINTR);
  CHECK(n == 1 && c == expected);
}

static pid_t spawn_role(const char *role, int a1, int a2) {
  char b1[32], b2[32];
  snprintf(b1, sizeof b1, "%d", a1);
  snprintf(b2, sizeof b2, "%d", a2);
  char *argv[] = {(char *)self_path, (char *)role, b1, b2, NULL};
  pid_t child = -1;
  int rc = posix_spawn(&child, self_path, NULL, NULL, argv, environ);
  if (rc != 0 || child <= 0) {
    fprintf(stderr, "FAIL spawn_role(%s): rc=%d (%s) child=%d\n",
            role, rc, strerror(rc), (int)child);
    fflush(stderr);
    _exit(2);
  }
  return child;
}

static void reset_sigchld(void) {
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = SIG_DFL;
  CHECK(sigaction(SIGCHLD, &sa, NULL) == 0);
}

static volatile sig_atomic_t chld_count;
static volatile sig_atomic_t last_chld_pid;
static volatile sig_atomic_t last_chld_code;
static volatile sig_atomic_t last_chld_status;
static volatile sig_atomic_t last_chld_signo;

static void on_sigchld(int sig, siginfo_t *info, void *ucontext) {
  (void)ucontext;
  chld_count++;
  last_chld_signo = sig;
  if (info) {
    last_chld_pid = (sig_atomic_t)info->si_pid;
    last_chld_code = info->si_code;
    last_chld_status = info->si_status;
  }
}

static void wait_for_chld_count(sig_atomic_t target) {
  for (int i = 0; i < 1000 && chld_count < target; i++) sleep_ms(5);
  CHECK(chld_count >= target);
}

// 1. wait(), waitpid(>0, -1, 0, <-1, INT_MIN -> ECHILD, WNOHANG -> 0).
static void test_wait_and_waitpid(void) {
  reset_sigchld();

  // INT_MIN must fail cleanly without UB (ECHILD on Waffle/POSIX, ESRCH on Linux wait4).
  errno = 0;
#ifdef __wasi__
  CHECK(waitpid(INT_MIN, NULL, 0) == -1 && errno == ECHILD);
#else
  CHECK(waitpid(INT_MIN, NULL, 0) == -1 && (errno == ECHILD || errno == ESRCH));
#endif

  // wait() reaps an exited child.
  pid_t c1 = spawn_role("exit", 17, 0);
  int st = 0;
  pid_t r;
  do { r = wait(&st); } while (r < 0 && errno == EINTR);
  CHECK(r == c1 && WIFEXITED(st) && WEXITSTATUS(st) == 17);

  // waitpid(0, ...) selects caller's pgrp; waitpid(-pgid, ...) selects explicit pgrp.
  int p_gate[2], p_pg_ready[2];
  CHECK(pipe(p_gate) == 0);
  CHECK(pipe(p_pg_ready) == 0);
  set_cloexec(p_gate[1]);
  set_cloexec(p_pg_ready[0]);
  pid_t same_pg = spawn_role("wait-eof-exit", p_gate[0], 21);
  pid_t other_pg = spawn_role("pgrp-exit", p_pg_ready[1], 34);
  CHECK(close(p_gate[0]) == 0);
  CHECK(close(p_pg_ready[1]) == 0);
  read_byte(p_pg_ready[0], 'P');
  CHECK(close(p_pg_ready[0]) == 0);

  // same_pg is still blocked on pipe, so waitpid(0, WNOHANG) must return 0 (not other_pg!).
  CHECK(waitpid(0, &st, WNOHANG) == 0);

  // Reap other_pg specifically via -other_pg.
  do { r = waitpid(-other_pg, &st, 0); } while (r < 0 && errno == EINTR);
  CHECK(r == other_pg && WIFEXITED(st) && WEXITSTATUS(st) == 34);

  // Release same_pg and reap via waitpid(0, ...).
  CHECK(close(p_gate[1]) == 0);
  do { r = waitpid(0, &st, 0); } while (r < 0 && errno == EINTR);
  CHECK(r == same_pg && WIFEXITED(st) && WEXITSTATUS(st) == 21);

  print_pass("1:wait_waitpid=ok");
}

// 2. waitid(P_ALL/P_PID/P_PGID, WEXITED/WSTOPPED/WCONTINUED, WNOWAIT peek, WNOHANG zeroed, EINVAL).
static void test_waitid_matrix(void) {
  reset_sigchld();

  siginfo_t si;
  errno = 0;
  CHECK(waitid(P_ALL, 0, &si, WNOHANG) == -1 && errno == EINVAL);

  int p_ready[2], p_go[2];
  CHECK(pipe(p_ready) == 0);
  CHECK(pipe(p_go) == 0);
  set_cloexec(p_ready[0]);
  set_cloexec(p_go[1]);
  pid_t c = spawn_role("pgrp-stop-ready", p_ready[1], p_go[0]);
  CHECK(close(p_ready[1]) == 0);
  CHECK(close(p_go[0]) == 0);
  read_byte(p_ready[0], 'R');
  CHECK(close(p_ready[0]) == 0);

  // WNOHANG with running child returns 0 and leaves both si_pid and si_signo zero!
  memset(&si, 0x5a, sizeof si);
  CHECK(waitid(P_PID, (id_t)c, &si, WEXITED | WNOHANG) == 0);
  CHECK(si.si_pid == 0 && si.si_signo == 0);

  // Stop child -> WNOWAIT peek then consuming WSTOPPED.
  CHECK(kill(c, SIGSTOP) == 0);
  int rc;
  do { rc = waitid(P_PGID, (id_t)c, &si, WSTOPPED | WNOWAIT); } while (rc < 0 && errno == EINTR);
  CHECK(rc == 0 && si.si_pid == c && si.si_signo == SIGCHLD &&
        si.si_code == CLD_STOPPED && si.si_status == SIGSTOP);
  memset(&si, 0, sizeof si);
  do { rc = waitid(P_PGID, (id_t)c, &si, WSTOPPED); } while (rc < 0 && errno == EINTR);
  CHECK(rc == 0 && si.si_pid == c && si.si_code == CLD_STOPPED && si.si_status == SIGSTOP);

  // Continue child -> WNOWAIT peek then consuming WCONTINUED.
  CHECK(kill(c, SIGCONT) == 0);
  memset(&si, 0, sizeof si);
  do { rc = waitid(P_PID, (id_t)c, &si, WCONTINUED | WNOWAIT); } while (rc < 0 && errno == EINTR);
  CHECK(rc == 0 && si.si_pid == c && si.si_signo == SIGCHLD && si.si_code == CLD_CONTINUED);
  memset(&si, 0, sizeof si);
  do { rc = waitid(P_PID, (id_t)c, &si, WCONTINUED); } while (rc < 0 && errno == EINTR);
  CHECK(rc == 0 && si.si_pid == c && si.si_code == CLD_CONTINUED);

  // Release child to exit(42) -> WNOWAIT peek then consuming WEXITED.
  write_byte(p_go[1], 'G');
  CHECK(close(p_go[1]) == 0);
  memset(&si, 0, sizeof si);
  do { rc = waitid(P_ALL, 0, &si, WEXITED | WNOWAIT); } while (rc < 0 && errno == EINTR);
  CHECK(rc == 0 && si.si_pid == c && si.si_signo == SIGCHLD &&
        si.si_code == CLD_EXITED && si.si_status == 42);
  memset(&si, 0, sizeof si);
  do { rc = waitid(P_PID, (id_t)c, &si, WEXITED); } while (rc < 0 && errno == EINTR);
  CHECK(rc == 0 && si.si_pid == c && si.si_code == CLD_EXITED && si.si_status == 42);

  // Already reaped -> ECHILD.
  errno = 0;
  CHECK(waitid(P_ALL, 0, &si, WEXITED) == -1 && errno == ECHILD);

  print_pass("2:waitid_matrix=ok");
}

// 3. SA_SIGINFO SIGCHLD: CLD_EXITED, CLD_KILLED, CLD_STOPPED, CLD_CONTINUED, and SA_NOCLDSTOP.
static void test_sigchld_siginfo_and_nocldstop(void) {
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_sigaction = on_sigchld;
  sa.sa_flags = SA_SIGINFO;
  CHECK(sigaction(SIGCHLD, &sa, NULL) == 0);

  // CLD_EXITED
  chld_count = 0;
  pid_t c1 = spawn_role("exit", 53, 0);
  wait_for_chld_count(1);
  CHECK(last_chld_signo == SIGCHLD && last_chld_pid == c1 &&
        last_chld_code == CLD_EXITED && last_chld_status == 53);
  int st = 0;
  pid_t r;
  do { r = waitpid(c1, &st, 0); } while (r < 0 && errno == EINTR);
  CHECK(r == c1 && WIFEXITED(st) && WEXITSTATUS(st) == 53);

  // Self-SIGCHLD after consuming CLD_EXITED must overwrite stale child info (never reuse c1/53).
  chld_count = 0;
  CHECK(kill(getpid(), SIGCHLD) == 0);
  wait_for_chld_count(1);
  CHECK(last_chld_signo == SIGCHLD && last_chld_pid == getpid() &&
        last_chld_code == SI_USER && last_chld_status == 0);
  chld_count = 0;
  CHECK(raise(SIGCHLD) == 0);
  wait_for_chld_count(1);
  CHECK(last_chld_signo == SIGCHLD && last_chld_pid == getpid() &&
        last_chld_code <= 0 && last_chld_status == 0);

  // CLD_KILLED
  int p_ready[2], p_go[2];
  CHECK(pipe(p_ready) == 0);
  CHECK(pipe(p_go) == 0);
  set_cloexec(p_ready[0]);
  set_cloexec(p_go[1]);
  chld_count = 0;
  pid_t c2 = spawn_role("stop-ready", p_ready[1], p_go[0]);
  CHECK(close(p_ready[1]) == 0);
  CHECK(close(p_go[0]) == 0);
  read_byte(p_ready[0], 'R');
  CHECK(close(p_ready[0]) == 0);
  CHECK(kill(c2, SIGKILL) == 0);
  wait_for_chld_count(1);
  CHECK(last_chld_signo == SIGCHLD && last_chld_pid == c2 &&
        last_chld_code == CLD_KILLED && last_chld_status == SIGKILL);
  do { r = waitpid(c2, &st, 0); } while (r < 0 && errno == EINTR);
  CHECK(r == c2 && WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL);
  CHECK(close(p_go[1]) == 0);

  // CLD_STOPPED & CLD_CONTINUED without SA_NOCLDSTOP, then suppressed with SA_NOCLDSTOP.
  CHECK(pipe(p_ready) == 0);
  CHECK(pipe(p_go) == 0);
  set_cloexec(p_ready[0]);
  set_cloexec(p_go[1]);
  pid_t c3 = spawn_role("stop-ready", p_ready[1], p_go[0]);
  CHECK(close(p_ready[1]) == 0);
  CHECK(close(p_go[0]) == 0);
  read_byte(p_ready[0], 'R');
  CHECK(close(p_ready[0]) == 0);

  chld_count = 0;
  CHECK(kill(c3, SIGSTOP) == 0);
  wait_for_chld_count(1);
  CHECK(last_chld_pid == c3 && last_chld_code == CLD_STOPPED && last_chld_status == SIGSTOP);
  siginfo_t si;
  int rc;
  do { rc = waitid(P_PID, (id_t)c3, &si, WSTOPPED); } while (rc < 0 && errno == EINTR);
  CHECK(rc == 0 && si.si_code == CLD_STOPPED);

  chld_count = 0;
  CHECK(kill(c3, SIGCONT) == 0);
  wait_for_chld_count(1);
  CHECK(last_chld_pid == c3 && last_chld_code == CLD_CONTINUED);
  do { rc = waitid(P_PID, (id_t)c3, &si, WCONTINUED); } while (rc < 0 && errno == EINTR);
  CHECK(rc == 0 && si.si_code == CLD_CONTINUED);

  // Now set SA_NOCLDSTOP: stop/continue must NOT increment chld_count!
  sa.sa_flags = SA_SIGINFO | SA_NOCLDSTOP;
  CHECK(sigaction(SIGCHLD, &sa, NULL) == 0);
  chld_count = 0;
  CHECK(kill(c3, SIGSTOP) == 0);
  do { rc = waitid(P_PID, (id_t)c3, &si, WSTOPPED); } while (rc < 0 && errno == EINTR);
  CHECK(rc == 0 && si.si_code == CLD_STOPPED);
  CHECK(kill(c3, SIGCONT) == 0);
  do { rc = waitid(P_PID, (id_t)c3, &si, WCONTINUED); } while (rc < 0 && errno == EINTR);
  CHECK(rc == 0 && si.si_code == CLD_CONTINUED);
  CHECK(chld_count == 0);

  // Exiting still emits SIGCHLD under SA_NOCLDSTOP.
  write_byte(p_go[1], 'G');
  CHECK(close(p_go[1]) == 0);
  wait_for_chld_count(1);
  CHECK(last_chld_pid == c3 && last_chld_code == CLD_EXITED && last_chld_status == 42);
  do { r = waitpid(c3, &st, 0); } while (r < 0 && errno == EINTR);
  CHECK(r == c3 && WIFEXITED(st) && WEXITSTATUS(st) == 42);

  print_pass("3:sigchld_siginfo_nocldstop=ok");
}

// 4. SA_NOCLDWAIT with handler (auto-reap + SIGCHLD delivered) and SIG_IGN (auto-reap + no SIGCHLD +
//    pre-existing zombie preserved + posix_spawn fast-exit & ENOENT under SIG_IGN).
static void test_auto_reap_and_posix_spawn(void) {
  // 4a. SA_NOCLDWAIT with SA_SIGINFO handler: child auto-reaps AND handler still fires.
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_sigaction = on_sigchld;
  sa.sa_flags = SA_SIGINFO | SA_NOCLDWAIT;
  CHECK(sigaction(SIGCHLD, &sa, NULL) == 0);

  chld_count = 0;
  pid_t c1 = spawn_role("exit", 11, 0);
  int st = 0;
  pid_t r;
  do { r = waitpid(-1, &st, 0); } while (r < 0 && errno == EINTR);
  CHECK(r == -1 && errno == ECHILD);
  wait_for_chld_count(1);
  CHECK(last_chld_pid == c1 && last_chld_code == CLD_EXITED && last_chld_status == 11);

  // 4b. Pre-existing zombie BEFORE switching to SIG_IGN is NOT retroactively reaped!
  reset_sigchld();
  int p_ready[2], p_go[2];
  CHECK(pipe(p_ready) == 0);
  CHECK(pipe(p_go) == 0);
  pid_t pre = spawn_role("exit", 77, 0);
  // Confirm `pre` is already a zombie via WNOWAIT before installing SIG_IGN.
  siginfo_t si;
  int rc;
  do { rc = waitid(P_PID, (id_t)pre, &si, WEXITED | WNOWAIT); } while (rc < 0 && errno == EINTR);
  CHECK(rc == 0 && si.si_pid == pre && si.si_code == CLD_EXITED && si.si_status == 77);

  memset(&sa, 0, sizeof sa);
  sa.sa_handler = SIG_IGN;
  CHECK(sigaction(SIGCHLD, &sa, NULL) == 0);

  // Spawn a new child under SIG_IGN: auto-reaps cleanly and posix_spawn returns 0 (never ECHILD!).
  pid_t ignored = spawn_role("exit", 0, 0);
  CHECK(ignored > 0);

  // Pre-existing zombie `pre` MUST still be reapable!
  do { r = waitpid(pre, &st, 0); } while (r < 0 && errno == EINTR);
  CHECK(r == pre && WIFEXITED(st) && WEXITSTATUS(st) == 77);

  // Wait for `ignored` to finish auto-reaping: waitpid(-1, ...) blocks until auto-reap -> ECHILD!
  do { r = waitpid(-1, &st, 0); } while (r < 0 && errno == EINTR);
  CHECK(r == -1 && errno == ECHILD);

  // 4c. Failing posix_spawn under SIG_IGN still reports exact ENOENT (never auto-reaped!).
  char *bad_argv[] = {"/no-such-s2a-binary", NULL};
  pid_t bad_pid = 999;
  int sp_rc = posix_spawn(&bad_pid, "/no-such-s2a-binary", NULL, NULL, bad_argv, environ);
  CHECK(sp_rc == ENOENT);
  // Ensure no leftover zombie from failed spawn.
  errno = 0;
  CHECK(waitpid(-1, &st, WNOHANG) == -1 && errno == ECHILD);

  CHECK(close(p_ready[0]) == 0 && close(p_ready[1]) == 0);
  CHECK(close(p_go[0]) == 0 && close(p_go[1]) == 0);
  reset_sigchld();

  print_pass("4:auto_reap_and_posix_spawn=ok");
}

enum stop_case { KILL_FIRST, CONTINUE_FATAL, IGNORE_CONT, BLOCK_CONT };
static volatile sig_atomic_t term_count;

static void count_term(int sig) {
  if (sig == SIGTERM) term_count++;
}

static void stopped_child(int gate, enum stop_case mode) {
  CHECK(setpgid(0, 0) == 0);
  struct sigaction action = {.sa_handler = SIG_IGN};
  CHECK(sigaction(SIGUSR1, &action, NULL) == 0);
  CHECK(sigaction(SIGCONT, &action, NULL) == 0);
  if (mode == IGNORE_CONT || mode == BLOCK_CONT) {
    action.sa_handler = count_term;
    CHECK(sigaction(SIGTERM, &action, NULL) == 0);
  }
  sigset_t mask;
  CHECK(sigemptyset(&mask) == 0);
  if (mode == BLOCK_CONT) {
    CHECK(sigaddset(&mask, SIGCONT) == 0 && sigaddset(&mask, SIGWINCH) == 0);
    CHECK(sigaddset(&mask, SIGUSR1) == 0 && sigaddset(&mask, SIGTSTP) == 0);
  }
  CHECK(sigprocmask(SIG_SETMASK, &mask, NULL) == 0);
  CHECK(raise(SIGSTOP) == 0);
  read_byte(gate, 'G');
  CHECK(term_count == 1);
  sigset_t pending;
  CHECK(sigpending(&pending) == 0);
  CHECK(sigismember(&pending, SIGTSTP) == 0);
  CHECK(sigismember(&pending, SIGCONT) == (mode == BLOCK_CONT));
  CHECK(sigismember(&pending, SIGUSR1) == (mode == BLOCK_CONT));
  CHECK(sigismember(&pending, SIGWINCH) == (mode == BLOCK_CONT));
  _exit(0);
}

// The gate keeps a continued child alive until the parent consumes WCONTINUED.
// A fatal default can win that race, so wait only for exit in that case.
static void test_stopped_delivery(enum stop_case mode) {
  int gate[2], status;
  CHECK(pipe(gate) == 0);
  set_cloexec(gate[1]);
  pid_t child = spawn_role("stopped", gate[0], mode);
  CHECK(close(gate[0]) == 0);
  const int events = WUNTRACED | WCONTINUED;
  CHECK(waitpid(child, &status, events) == child && WIFSTOPPED(status));
  CHECK(WSTOPSIG(status) == SIGSTOP);
  CHECK(kill(child, SIGUSR1) == 0 && kill(child, SIGWINCH) == 0);
  CHECK(kill(child, SIGTSTP) == 0);
  CHECK(kill(mode == CONTINUE_FATAL ? -child : child, SIGTERM) == 0);
  CHECK(waitpid(child, &status, events | WNOHANG) == 0);
  CHECK(kill(child, mode == KILL_FIRST ? SIGKILL : SIGCONT) == 0);
  if (mode == IGNORE_CONT || mode == BLOCK_CONT) {
    CHECK(waitpid(child, &status, events) == child && WIFCONTINUED(status));
    write_byte(gate[1], 'G');
    CHECK(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0);
  } else {
    CHECK(waitpid(child, &status, 0) == child && WIFSIGNALED(status));
    CHECK(WTERMSIG(status) == (mode == KILL_FIRST ? SIGKILL : SIGTERM));
  }
  CHECK(close(gate[1]) == 0);
}

// A caught USR1 must not reach user code before an unblocked fatal default.
static void unexpected_handler(int sig) {
  (void)sig;
  _exit(42);
}

static void ordered_child(void) {
  struct sigaction action = {.sa_handler = unexpected_handler};
  CHECK(sigaction(SIGUSR1, &action, NULL) == 0);
  action.sa_handler = SIG_DFL;
  CHECK(sigaction(SIGHUP, &action, NULL) == 0);
  CHECK(sigaction(SIGSEGV, &action, NULL) == 0);
  CHECK(sigaction(SIGTERM, &action, NULL) == 0);
  CHECK(sigaction(SIGSYS, &action, NULL) == 0);
  sigset_t empty;
  CHECK(sigemptyset(&empty) == 0 && sigprocmask(SIG_SETMASK, &empty, NULL) == 0);
  CHECK(raise(SIGSTOP) == 0);
  _exit(43);
}

static void test_signal_order(int first, int second, int expected) {
  int status;
  pid_t child = spawn_role("ordered", 0, 0);
  CHECK(waitpid(child, &status, WUNTRACED) == child && WIFSTOPPED(status));
  CHECK(kill(child, first) == 0 && kill(child, second) == 0);
  CHECK(kill(child, SIGCONT) == 0);
  CHECK(waitpid(child, &status, 0) == child && WIFSIGNALED(status));
  CHECK(WTERMSIG(status) == expected);
}

// Blocking both signals lets the worker check what continued it after the
// session leader died. The worker and its parent share the foreground group.
static void foreground_worker(int report) {
  sigset_t blocked, pending;
  CHECK(sigemptyset(&blocked) == 0 && sigaddset(&blocked, SIGHUP) == 0);
  CHECK(sigaddset(&blocked, SIGCONT) == 0);
  CHECK(sigprocmask(SIG_SETMASK, &blocked, NULL) == 0);
  CHECK(raise(SIGSTOP) == 0);
  CHECK(sigpending(&pending) == 0);
  CHECK(sigismember(&pending, SIGHUP) == 1 && sigismember(&pending, SIGCONT) == 1);
  write_byte(report, 'C');
  _exit(0);
}

static void terminal_leader(int slave, int report) {
  CHECK(setsid() > 0 && ioctl(slave, TIOCSCTTY, 0) == 0);
  struct sigaction action = {.sa_handler = SIG_DFL};
  CHECK(sigaction(SIGHUP, &action, NULL) == 0);
  sigset_t empty;
  CHECK(sigemptyset(&empty) == 0 && sigprocmask(SIG_SETMASK, &empty, NULL) == 0);
  pid_t worker = spawn_role("foreground", report, 0);
  int status;
  CHECK(waitpid(worker, &status, WUNTRACED) == worker && WIFSTOPPED(status));
  CHECK(raise(SIGSTOP) == 0);
  _exit(44);
}

static void test_master_hangup(void) {
  int master, slave, report[2], status;
  CHECK(openpty(&master, &slave, NULL, NULL, NULL) == 0);
  CHECK(pipe(report) == 0);
  set_cloexec(master);
  set_cloexec(report[0]);
  CHECK(fcntl(slave, F_SETFD, 0) == 0);
  pid_t leader = spawn_role("terminal", slave, report[1]);
  CHECK(close(slave) == 0 && close(report[1]) == 0);
  CHECK(waitpid(leader, &status, WUNTRACED) == leader && WIFSTOPPED(status));
  CHECK(close(master) == 0);
  CHECK(waitpid(leader, &status, 0) == leader && WIFSIGNALED(status));
  CHECK(WTERMSIG(status) == SIGHUP);
  read_byte(report[0], 'C');
  CHECK(close(report[0]) == 0);
}

int main(int argc, char **argv) {
  self_path = argv[0];
  if (argc >= 4) {
    const char *role = argv[1];
    int a1 = atoi(argv[2]);
    int a2 = atoi(argv[3]);
    if (strcmp(role, "ordered") == 0) ordered_child();
    if (strcmp(role, "foreground") == 0) foreground_worker(a1);
    if (strcmp(role, "terminal") == 0) terminal_leader(a1, a2);
    if (strcmp(role, "stopped") == 0) stopped_child(a1, a2);
    if (strcmp(role, "exit") == 0) _exit(a1);
    if (strcmp(role, "pgrp-exit") == 0) {
      CHECK(setpgid(0, 0) == 0);
      write_byte(a1, 'P');
      _exit(a2);
    }
    if (strcmp(role, "wait-eof-exit") == 0) {
      char buf;
      ssize_t n;
      do { n = read(a1, &buf, 1); } while (n < 0 && errno == EINTR);
      _exit(a2);
    }
    if (strcmp(role, "stop-ready") == 0 || strcmp(role, "pgrp-stop-ready") == 0) {
      if (strcmp(role, "pgrp-stop-ready") == 0) CHECK(setpgid(0, 0) == 0);
      write_byte(a1, 'R');
      read_byte(a2, 'G');
      _exit(42);
    }
    _exit(99);
  }

  test_wait_and_waitpid();
  test_waitid_matrix();
  test_sigchld_siginfo_and_nocldstop();
  test_auto_reap_and_posix_spawn();
  test_stopped_delivery(KILL_FIRST);
  test_stopped_delivery(CONTINUE_FATAL);
  test_stopped_delivery(IGNORE_CONT);
  test_stopped_delivery(BLOCK_CONT);
  print_pass("5:stopped_delivery=ok");
  test_signal_order(SIGHUP, SIGSEGV, SIGSEGV);
  test_signal_order(SIGTERM, SIGSYS, SIGSYS);
  test_signal_order(SIGUSR1, SIGTERM, SIGTERM);
  print_pass("6:signal_order=ok");
  test_master_hangup();
  print_pass("7:master_hangup=ok");
  return 0;
}

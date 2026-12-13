// Signal state before fork and in the newly published child.
#include <signal.h>
#include <sys/time.h>
#include <time.h>

static volatile sig_atomic_t hits, chld_code, chld_pid, chld_hits;

static void count_usr1(int signo) {
  if (signo == SIGUSR1)
    hits++;
}

static void remember_chld(int signo, siginfo_t *info, void *context) {
  (void)signo;
  (void)context;
  chld_hits++;
  chld_code = info->si_code;
  chld_pid = info->si_pid;
}

static void install_usr1(void (*handler)(int)) {
  struct sigaction action = {.sa_handler = handler};
  sigemptyset(&action.sa_mask);
  check(sigaction(SIGUSR1, &action, NULL) == 0, "install SIGUSR1");
}

static void change_mask(int how, int signo) {
  sigset_t set;
  check(sigemptyset(&set) == 0 && sigaddset(&set, signo) == 0, "signal set");
  check(sigprocmask(how, &set, NULL) == 0, "change signal mask");
}

static void expect_pending(int signo, int expected) {
  sigset_t set;
  check(sigpending(&set) == 0 && sigismember(&set, signo) == expected,
        "unexpected pending signals");
}

static void no_children(void) {
  int status;
  check(waitpid(-1, &status, WNOHANG) == -1 && errno == ECHILD, "expected ECHILD");
}

static void inherited_chld_flags(int flags) {
  struct sigaction action;
  check(sigaction(SIGCHLD, NULL, &action) == 0 && (action.sa_flags & flags) == flags,
        "SIGCHLD flags");
  pid_t grandchild = start_child();
  if (!grandchild) {
    check(raise(SIGSTOP) == 0, "grandchild stop");
    _exit(0);
  }
  int status;
  check(waitpid(grandchild, &status, WUNTRACED) == grandchild && WIFSTOPPED(status) &&
            WSTOPSIG(status) == SIGSTOP,
        "observe stop");
  sig_atomic_t stops = chld_hits;
  check(kill(grandchild, SIGCONT) == 0, "continue grandchild");
  pid_t result;
  do {
    result = waitpid(grandchild, &status, 0);
  } while (result < 0 && errno == EINTR);
  check(result == -1 && errno == ECHILD, "SA_NOCLDWAIT ignored");
  check(stops == 0, "SA_NOCLDSTOP ignored");
}

static void signals(void) {
  install_usr1(count_usr1);
  change_mask(SIG_BLOCK, SIGUSR1);
  const int flags = SA_NOCLDSTOP | SA_NOCLDWAIT;
  struct sigaction action = {.sa_sigaction = remember_chld, .sa_flags = flags | SA_SIGINFO};
  sigemptyset(&action.sa_mask);
  struct sigaction previous;
  check(sigaction(SIGCHLD, &action, &previous) == 0, "install SIGCHLD flags");
  int gate[2];
  check(pipe(gate) == 0, "signal gate");
  pid_t pid = start_child();
  if (!pid) {
    check(close(gate[1]) == 0, "close gate writer");
    expect_bytes(gate[0], "G");
    check(raise(SIGUSR1) == 0 && hits == 0, "inherited mask");
    expect_pending(SIGUSR1, 1);
    change_mask(SIG_UNBLOCK, SIGUSR1);
    check(hits == 1, "inherited handler");
    inherited_chld_flags(flags);
    _exit(0);
  }
  // Restore normal reaping before allowing the child to exit.
  check(sigaction(SIGCHLD, &previous, NULL) == 0, "restore SIGCHLD");
  check(write(gate[1], "G", 1) == 1, "open signal gate");
  expect_exit(pid, 0);
  check(hits == 0, "child signal reached parent");
}

static void clean_child(void) {
  struct sigaction action = {.sa_sigaction = remember_chld, .sa_flags = SA_SIGINFO};
  sigemptyset(&action.sa_mask);
  check(sigaction(SIGCHLD, &action, NULL) == 0, "track SIGCHLD");
  change_mask(SIG_BLOCK, SIGCHLD);
  change_mask(SIG_BLOCK, SIGUSR1);
  check(raise(SIGUSR1) == 0, "queue SIGUSR1");
  pid_t first = start_child();
  if (!first)
    _exit(33);
  siginfo_t info;
  check(waitid(P_PID, (id_t)first, &info, WEXITED | WNOWAIT) == 0 && info.si_pid == first &&
            info.si_status == 33,
        "retain exited child");
  expect_pending(SIGCHLD, 1);
  expect_pending(SIGUSR1, 1);

  struct sigevent event = {.sigev_notify = SIGEV_NONE};
  timer_t timer;
  check(timer_create(CLOCK_MONOTONIC, &event, &timer) == 0, "create parent timer");
  const struct itimerspec arm = {.it_value.tv_sec = 3600};
  check(timer_settime(timer, 0, &arm, NULL) == 0, "arm parent timer");
  check(alarm(3600) == 0, "arm alarm");
  pid_t pid = start_child();
  struct itimerspec state;
  if (!pid) {
    no_children();
    expect_pending(SIGUSR1, 0);
    expect_pending(SIGCHLD, 0);
    check(alarm(0) == 0, "inherited alarm");
    check(timer_gettime(timer, &state) == -1 && errno == EINVAL, "inherited timer");
    change_mask(SIG_UNBLOCK, SIGCHLD);
    check(chld_hits == 0 && raise(SIGCHLD) == 0 && chld_hits == 1 && chld_code != CLD_EXITED &&
              chld_pid != first,
          "stale SIGCHLD information");
    _exit(0);
  }
  check(alarm(0) > 0, "lost parent alarm");
  check(timer_gettime(timer, &state) == 0 && state.it_value.tv_sec > 0, "lost parent timer");
  check(timer_delete(timer) == 0, "delete timer");
  expect_pending(SIGUSR1, 1);
  expect_exit(pid, 0);
  expect_exit(first, 33);
}

static volatile sig_atomic_t handler_errno;

static void fork_from_handler(int signo) {
  (void)signo;
  pid_t pid = fork();
  if (!pid)
    _exit(EXIT_FAILURE);
  handler_errno = pid < 0 ? errno : 0;
}

static void unsupported_handler(void) {
  install_usr1(fork_from_handler);
  check(raise(SIGUSR1) == 0 && handler_errno == ENOSYS, "fork from handler");
  no_children();
}

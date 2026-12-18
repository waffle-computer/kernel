// sigqueue through a compiled C guest. The raw siginfo record carries the sender's pid and uid
// and the value to sigtimedwait and to an SA_SIGINFO handler; signalfd carries them too.
// The guest fills its stack with nonzero bytes first, so a word libc reads but nobody wrote shows.
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/signalfd.h>
#include <sys/wait.h>
#include <unistd.h>
#include <wasi/waffle_siginfo.h>

#define CHILD_MODE "child"
#define QUEUED_RT_SIGNAL 40
#define INVALID_SIGNAL 65
#define MISSING_PID 999999
#define FIRST_VALUE 0x1234
#define SECOND_VALUE 0x5678
#define RT_VALUE (-7)
#define SIGNALFD_VALUE 0x55aa
#define HANDLER_VALUE 77
#define CHILD_VALUE 9
#define DIRTY_STACK_BYTES 4096
#define DIRTY_BYTE 0xa5
// The kernel's record is 24 bytes, with the uid inside it. A libc whose own record is longer looks
// for the uid behind those bytes, where the kernel writes nothing, and has to report 0.
#define KERNEL_RECORD_BYTES 24
#define REPORTED_UID (WAFFLE_RAW_SIGINFO_SIZE == KERNEL_RECORD_BYTES ? getuid() : 0)

extern char **environ;

__attribute__((noinline)) static void dirty_stack(void) {
  volatile unsigned char bytes[DIRTY_STACK_BYTES];
  for (int i = 0; i < DIRTY_STACK_BYTES; i++) bytes[i] = DIRTY_BYTE;
}

static void fail(const char *expr, int line) {
  fprintf(stderr, "FAIL line %d: %s (errno=%d)\n", line, expr, errno);
  fflush(stderr);
  _exit(2);
}

#define CHECK(cond)          \
  do {                       \
    if (!(cond))             \
      fail(#cond, __LINE__); \
  } while (0)

static int queue_signal(pid_t pid, int sig, int value) {
  union sigval sent = {.sival_int = value};
  return sigqueue(pid, sig, sent);
}

static int refused_with(int rc, int expected) { return rc == -1 && errno == expected; }

static void block_only(int sig, sigset_t *set) {
  CHECK(sigemptyset(set) == 0);
  CHECK(sigaddset(set, sig) == 0);
  CHECK(sigprocmask(SIG_BLOCK, set, NULL) == 0);
}

static siginfo_t take_now(const sigset_t *set, int expected) {
  static const struct timespec zero = {0, 0};
  siginfo_t info;
  memset(&info, DIRTY_BYTE, sizeof info);
  dirty_stack();
  CHECK(sigtimedwait(set, &info, &zero) == expected);
  return info;
}

static void expect_nothing_pending(const sigset_t *set) {
  static const struct timespec zero = {0, 0};
  errno = 0;
  CHECK(sigtimedwait(set, NULL, &zero) == -1 && errno == EAGAIN);
}

static void check_probe_and_refusals(void) {
  CHECK(queue_signal(getpid(), 0, 0) == 0);
  CHECK(refused_with(queue_signal(MISSING_PID, 0, 0), ESRCH));
  CHECK(refused_with(kill(MISSING_PID, 0), ESRCH));
  CHECK(refused_with(queue_signal(0, SIGUSR1, FIRST_VALUE), ESRCH));
  CHECK(refused_with(queue_signal(-1, SIGUSR1, FIRST_VALUE), ESRCH));
  CHECK(refused_with(queue_signal(-getpid(), SIGUSR1, FIRST_VALUE), ESRCH));
  CHECK(refused_with(queue_signal(0, INVALID_SIGNAL, FIRST_VALUE), ESRCH));
  CHECK(refused_with(queue_signal(getpid(), INVALID_SIGNAL, 0), EINVAL));
  CHECK(refused_with(kill(getpid(), INVALID_SIGNAL), EINVAL));
  printf("probe: self ok, missing ESRCH, pid<=0 ESRCH, bad signal EINVAL\n");
}

static void check_sigtimedwait(void) {
  sigset_t set;
  block_only(SIGUSR1, &set);
  CHECK(queue_signal(getpid(), SIGUSR1, FIRST_VALUE) == 0);
  siginfo_t info = take_now(&set, SIGUSR1);
  CHECK(info.si_code == SI_QUEUE && info.si_pid == getpid() && info.si_int == FIRST_VALUE);
  CHECK(info.si_uid == REPORTED_UID);
  printf("sigtimedwait: code=SI_QUEUE pid=self value=%#x\n", info.si_int);

  CHECK(queue_signal(getpid(), SIGUSR1, FIRST_VALUE) == 0);
  CHECK(queue_signal(getpid(), SIGUSR1, SECOND_VALUE) == 0);
  info = take_now(&set, SIGUSR1);
  CHECK(info.si_code == SI_QUEUE && info.si_int == FIRST_VALUE);
  expect_nothing_pending(&set);
  printf("pending keeps first: value=%#x\n", info.si_int);

  CHECK(kill(getpid(), SIGUSR1) == 0);
  info = take_now(&set, SIGUSR1);
  CHECK(info.si_code == SI_USER);
  printf("kill stays SI_USER\n");

  CHECK(queue_signal(getpid(), SIGUSR1, FIRST_VALUE) == 0);
  CHECK(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
  CHECK(signal(SIGUSR1, SIG_DFL) != SIG_ERR);
  expect_nothing_pending(&set);
  CHECK(queue_signal(getpid(), SIGUSR1, SECOND_VALUE) == 0);
  info = take_now(&set, SIGUSR1);
  CHECK(info.si_code == SI_QUEUE && info.si_int == SECOND_VALUE);
  printf("ignore drops the value: next value=%#x\n", info.si_int);
  CHECK(sigprocmask(SIG_UNBLOCK, &set, NULL) == 0);

  block_only(QUEUED_RT_SIGNAL, &set);
  CHECK(queue_signal(getpid(), QUEUED_RT_SIGNAL, RT_VALUE) == 0);
  info = take_now(&set, QUEUED_RT_SIGNAL);
  CHECK(info.si_code == SI_QUEUE && info.si_pid == getpid() && info.si_int == RT_VALUE);
  CHECK(sigprocmask(SIG_UNBLOCK, &set, NULL) == 0);
  printf("real-time signal %d: value=%d\n", QUEUED_RT_SIGNAL, info.si_int);
}

static void read_queued_record(int fd, int sig, int value) {
  struct signalfd_siginfo record;
  memset(&record, 0, sizeof record);
  CHECK(read(fd, &record, sizeof record) == (ssize_t)sizeof record);
  CHECK(record.ssi_signo == (uint32_t)sig && record.ssi_code == SI_QUEUE);
  CHECK(record.ssi_pid == (uint32_t)getpid() && record.ssi_uid == (uint32_t)getuid());
  CHECK(record.ssi_int == value && record.ssi_ptr == (uint64_t)(uint32_t)value);
}

static void check_signalfd(void) {
  sigset_t set;
  CHECK(sigemptyset(&set) == 0);
  CHECK(sigaddset(&set, SIGUSR2) == 0);
  CHECK(sigaddset(&set, QUEUED_RT_SIGNAL) == 0);
  CHECK(sigprocmask(SIG_BLOCK, &set, NULL) == 0);
  int fd = signalfd(-1, &set, SFD_NONBLOCK | SFD_CLOEXEC);
  CHECK(fd >= 0);
  CHECK(queue_signal(getpid(), SIGUSR2, SIGNALFD_VALUE) == 0);
  read_queued_record(fd, SIGUSR2, SIGNALFD_VALUE);
  CHECK(queue_signal(getpid(), QUEUED_RT_SIGNAL, RT_VALUE) == 0);
  read_queued_record(fd, QUEUED_RT_SIGNAL, RT_VALUE);
  struct signalfd_siginfo record;
  errno = 0;
  CHECK(read(fd, &record, sizeof record) == -1 && errno == EAGAIN);
  CHECK(close(fd) == 0);
  CHECK(sigprocmask(SIG_UNBLOCK, &set, NULL) == 0);
  printf("signalfd: code=SI_QUEUE pid=self uid=%u int=%#x\n", (unsigned)getuid(),
         SIGNALFD_VALUE);
}

static volatile sig_atomic_t handled_code = 0;
static volatile sig_atomic_t handled_pid = 0;
static volatile sig_atomic_t handled_uid = 0;
static volatile sig_atomic_t handled_value = 0;

static void on_queued(int sig, siginfo_t *info, void *context) {
  (void)sig;
  (void)context;
  handled_code = info->si_code;
  handled_pid = info->si_pid;
  handled_uid = (sig_atomic_t)info->si_uid;
  handled_value = info->si_value.sival_int;
}

static void check_handler(void) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_sigaction = on_queued;
  action.sa_flags = SA_SIGINFO;
  CHECK(sigemptyset(&action.sa_mask) == 0);
  CHECK(sigaction(SIGUSR1, &action, NULL) == 0);
  dirty_stack();
  CHECK(queue_signal(getpid(), SIGUSR1, HANDLER_VALUE) == 0);
  CHECK(handled_code == SI_QUEUE && handled_pid == getpid());
  CHECK(handled_uid == (sig_atomic_t)REPORTED_UID && handled_value == HANDLER_VALUE);
  CHECK(signal(SIGUSR1, SIG_DFL) != SIG_ERR);
  printf("handler: code=SI_QUEUE pid=self value=%d\n", HANDLER_VALUE);
}

static int run_child(void) {
  pid_t parent = getppid();
  CHECK(refused_with(kill(parent, 0), EPERM));
  CHECK(refused_with(queue_signal(parent, 0, 0), EPERM));
  CHECK(refused_with(kill(parent, SIGUSR1), EPERM));
  CHECK(refused_with(queue_signal(parent, SIGUSR1, CHILD_VALUE), EPERM));
  printf("child: kill and sigqueue to its parent both EPERM\n");
  sigset_t set;
  CHECK(sigemptyset(&set) == 0);
  CHECK(sigaddset(&set, SIGUSR1) == 0);
  siginfo_t info;
  memset(&info, 0, sizeof info);
  CHECK(sigwaitinfo(&set, &info) == SIGUSR1);
  CHECK(info.si_code == SI_QUEUE && info.si_pid == parent && info.si_int == CHILD_VALUE);
  printf("child: value=%d from parent\n", info.si_int);
  fflush(stdout);
  return 0;
}

static void check_child(const char *self) {
  sigset_t set;
  block_only(SIGUSR1, &set);
  char *child_argv[] = {(char *)self, CHILD_MODE, NULL};
  pid_t child = 0;
  fflush(stdout);
  CHECK(posix_spawn(&child, self, NULL, NULL, child_argv, environ) == 0);
  CHECK(kill(child, 0) == 0);
  CHECK(queue_signal(child, 0, 0) == 0);
  CHECK(queue_signal(child, SIGUSR1, CHILD_VALUE) == 0);
  int status = 0;
  CHECK(waitpid(child, &status, 0) == child);
  CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
  CHECK(sigprocmask(SIG_UNBLOCK, &set, NULL) == 0);
  printf("parent: probe and sigqueue to its child ok\n");
}

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], CHILD_MODE) == 0) return run_child();
  check_probe_and_refusals();
  check_sigtimedwait();
  check_signalfd();
  check_handler();
  check_child(argv[0]);
  fflush(stdout);
  return 0;
}

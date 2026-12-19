// A private SIGCHLD survives exec. A real child's exit joins it before a second exec.
// Each consumer must see the private delivery first and the child's exact status second.
#define _GNU_SOURCE
#include "fixture.h"
#include <signal.h>
#include <spawn.h>
#include <sys/signalfd.h>
#include <sys/wait.h>

enum { child_exit = 42, deliveries = 2 };
static char *program, *mode;
static sigset_t set;
static char *env[] = {NULL};
static volatile sig_atomic_t seen, codes[deliveries], pids[deliveries], statuses[deliveries];

static void collect(int sig, siginfo_t *info, void *context) {
  if (sig != SIGCHLD || seen == deliveries) _exit(1);
  codes[seen] = info->si_code;
  pids[seen] = info->si_pid;
  statuses[seen] = info->si_status;
  ++seen;
}

static void consume(void) {
  if (!strcmp(mode, "handler")) {
    struct sigaction action = {.sa_sigaction = collect, .sa_flags = SA_SIGINFO};
    REQUIRE(!sigemptyset(&action.sa_mask) && !sigaction(SIGCHLD, &action, NULL));
    REQUIRE(!pthread_sigmask(SIG_UNBLOCK, &set, NULL));
    return;
  }
  if (!strcmp(mode, "fd")) {
    int fd = signalfd(-1, &set, SFD_NONBLOCK | SFD_CLOEXEC);
    struct signalfd_siginfo records[deliveries];
    REQUIRE(fd >= 0 && read(fd, records, sizeof records) == sizeof records);
    REQUIRE(!close(fd));
    for (int i = 0; i < deliveries; ++i) {
      REQUIRE(records[i].ssi_signo == SIGCHLD);
      codes[i] = records[i].ssi_code;
      pids[i] = records[i].ssi_pid;
      statuses[i] = records[i].ssi_status;
    }
    seen = deliveries;
    return;
  }
  struct timespec now = {0};
  for (int i = 0; i < deliveries; ++i) {
    siginfo_t info = {0};
    REQUIRE(sigtimedwait(&set, &info, &now) == SIGCHLD);
    collect(SIGCHLD, &info, NULL);
  }
}

static void verify(pid_t child) {
  consume();
  REQUIRE(seen == deliveries);
#ifdef __wasi__
  // Exec strips inherited sender information.
  REQUIRE(codes[0] == SI_USER && pids[0] == 0);
#else
  REQUIRE((codes[0] == SI_TKILL || codes[0] == SI_USER) && pids[0] == getpid());
#endif
  REQUIRE(codes[1] == CLD_EXITED && pids[1] == child && statuses[1] == child_exit);
  sigset_t pending;
  REQUIRE(!sigpending(&pending) && !sigismember(&pending, SIGCHLD));
  int status;
  REQUIRE(waitpid(child, &status, 0) == child && WIFEXITED(status));
  REQUIRE(WEXITSTATUS(status) == child_exit);
  say("%s private then child exit %d\n", mode, (int)statuses[1]);
}

static void with_child(void) {
  char *args[] = {program, "exit", NULL};
  pid_t child;
  REQUIRE(!posix_spawn(&child, program, NULL, NULL, args, env));
  siginfo_t info = {0};
  REQUIRE(!waitid(P_PID, child, &info, WEXITED | WNOWAIT));
  REQUIRE(info.si_pid == child && info.si_code == CLD_EXITED && info.si_status == child_exit);
  char pid[24];
  snprintf(pid, sizeof pid, "%d", child);
  char *next[] = {program, mode, "verify", pid, NULL};
  execve(program, next, env);
  _exit(1);
}

static void *replace(void *arg) {
  REQUIRE(!pthread_kill(pthread_self(), SIGCHLD));
  char *args[] = {program, mode, "child", NULL};
  execve(program, args, env);
  _exit(1);
}

int main(int argc, char **argv) {
  REQUIRE(argc >= 2);
  program = argv[0];
  mode = argv[1];
  if (!strcmp(mode, "exit")) return child_exit;
  REQUIRE(!sigemptyset(&set) && !sigaddset(&set, SIGCHLD));
  if (argc == 4) {
    verify(atoi(argv[3]));
    return 0;
  }
  if (argc == 2) {
    char *args[] = {program, mode, "secondary", NULL};
    pid_t pid;
    int status;
    REQUIRE(!posix_spawn(&pid, program, NULL, NULL, args, env));
    REQUIRE(waitpid(pid, &status, 0) == pid && WIFEXITED(status) && !WEXITSTATUS(status));
  }
  if (argc == 3 && !strcmp(argv[2], "child")) with_child();
  REQUIRE(!pthread_sigmask(SIG_BLOCK, &set, NULL));
  REQUIRE(signal(SIGCHLD, SIG_DFL) != SIG_ERR);
  if (argc == 2) replace(NULL);
  join(start(replace, NULL));
  return 1;
}

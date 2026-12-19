// Each child unblocks both sets after exec. Its parent reports the terminating signal.
#include "fixture.h"
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#ifndef __wasi__
#include <sys/prctl.h>
#endif

static char *program, *mode;
static sigset_t blocked;

static void unexpected(int sig) { _exit(1); }

static int take_hup(void) {
  sigset_t set;
  struct timespec now = {0};
  REQUIRE(!sigemptyset(&set) && !sigaddset(&set, SIGHUP));
  int got = sigtimedwait(&set, NULL, &now);
  REQUIRE(got == SIGHUP || (got == -1 && errno == EAGAIN));
  return got == SIGHUP;
}

static int pending(int sig) {
  sigset_t set;
  REQUIRE(!sigpending(&set));
  return sigismember(&set, sig);
}

static void *take_shared(void *arg) {
  REQUIRE(take_hup() && !take_hup());
  return arg;
}

static int resend(void) {
  return !strcmp(mode, "resend-before") || !strcmp(mode, "resend-after");
}

// One private and one shared HUP survived exec. A repeat of the shared one coalesces.
static void check_resend(void) {
  if (!strcmp(mode, "resend-before")) REQUIRE(!kill(getpid(), SIGHUP));
  REQUIRE(take_hup() && pending(SIGHUP) == 1);
  if (!strcmp(mode, "resend-after")) REQUIRE(!kill(getpid(), SIGHUP));
  REQUIRE(take_hup() && !take_hup());
}

static void finish(void) {
  REQUIRE(pending(SIGHUP) == 1 && pending(SIGSEGV) == 1 && pending(SIGTERM) == 0);
  if (resend()) check_resend();
  if (!strcmp(mode, "late")) REQUIRE(!kill(getpid(), SIGHUP));
  if (!strcmp(mode, "same") || !strcmp(mode, "late")) {
    // The remaining HUP belongs to the process, so SEGV wins when we unblock both.
    REQUIRE(take_hup() && pending(SIGHUP) == 1);
  }
  if (!strcmp(mode, "consumed")) {
    REQUIRE(take_hup() && pending(SIGHUP) == 0);
    REQUIRE(!kill(getpid(), SIGHUP));
  }
  if (!strcmp(mode, "peer")) {
    REQUIRE(!kill(getpid(), SIGHUP));
    join(start(take_shared, NULL));
    REQUIRE(pending(SIGHUP) == 1);
  }
  say("%s pending before unblock\n", mode);
  REQUIRE(!pthread_sigmask(SIG_UNBLOCK, &blocked, NULL));
  _exit(1);
}

static void exec_stage(char *stage) {
  char *args[] = {program, mode, stage, NULL};
  char *env[] = {NULL};
  if (!strcmp(mode, "refused")) {
    REQUIRE(execve("/missing-priority-exec", args, env) == -1 && errno == ENOENT);
    finish();
  }
  execve(program, args, env);
  _exit(1);
}

static void *replace(void *arg) {
  REQUIRE(!kill(getpid(), SIGSEGV));
  if (strcmp(mode, "process")) REQUIRE(!pthread_kill(pthread_self(), SIGHUP));
  if (!strcmp(mode, "process") || !strcmp(mode, "same") || resend())
    REQUIRE(!kill(getpid(), SIGHUP));
  exec_stage(!strcmp(mode, "late") ? "again" : "after");
  return arg;
}

static void child(const char *stage) {
#ifndef __wasi__
  // A successful exec resets dumpability.
  REQUIRE(!prctl(PR_SET_DUMPABLE, 0));
#endif
  REQUIRE(!sigemptyset(&blocked) && !sigaddset(&blocked, SIGHUP));
  REQUIRE(!sigaddset(&blocked, SIGSEGV) && !sigaddset(&blocked, SIGTERM));
  if (!strcmp(stage, "after")) finish();
  if (!strcmp(stage, "again")) exec_stage("after");
  REQUIRE(!pthread_sigmask(SIG_BLOCK, &blocked, NULL));
  REQUIRE(signal(SIGSEGV, SIG_DFL) != SIG_ERR);
  REQUIRE(signal(SIGHUP, SIG_DFL) != SIG_ERR);
  if (!strcmp(mode, "main") || !strcmp(mode, "secondary"))
    REQUIRE(signal(SIGHUP, unexpected) != SIG_ERR);
  if (!strcmp(stage, "main")) {
    replace(NULL);
    return;
  }
  REQUIRE(!pthread_kill(pthread_self(), SIGTERM));
  join(start(replace, NULL));
}

static void report(char *caller) {
  char *args[] = {program, mode, caller, NULL};
  char *env[] = {NULL};
  pid_t pid;
  int status;
  REQUIRE(!posix_spawn(&pid, program, NULL, NULL, args, env));
  REQUIRE(waitpid(pid, &status, 0) == pid && WIFSIGNALED(status));
#ifndef __wasi__
  REQUIRE(!WCOREDUMP(status));
#endif
  say("%s %s ended by %d\n", caller, mode, WTERMSIG(status));
}

int main(int argc, char **argv) {
  REQUIRE(argc == 2 || argc == 3);
  program = argv[0];
  mode = argv[1];
  if (argc == 3) {
    child(argv[2]);
    return 1;
  }
  if (strcmp(mode, "secondary")) report("main");
  if (!strcmp(mode, "secondary") || !strcmp(mode, "late") || !strcmp(mode, "peer") || resend())
    report("secondary");
  return 0;
}

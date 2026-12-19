// The exec caller's private signals stay separate from those sent to the process.
// Each child unblocks both sets after exec. Its parent compares the exit signal with Linux.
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

static void take_hup(void) {
  sigset_t set;
  struct timespec now = {0};
  REQUIRE(!sigemptyset(&set) && !sigaddset(&set, SIGHUP));
  REQUIRE(sigtimedwait(&set, NULL, &now) == SIGHUP);
}

static int pending(int sig) {
  sigset_t set;
  REQUIRE(!sigpending(&set));
  return sigismember(&set, sig);
}

static void finish(void) {
  REQUIRE(pending(SIGHUP) == 1 && pending(SIGSEGV) == 1 && pending(SIGTERM) == 0);
  if (!strcmp(mode, "same")) {
    take_hup();
    // The remaining HUP belongs to the process, so SEGV wins when we unblock both.
    REQUIRE(pending(SIGHUP) == 1);
  }
  if (!strcmp(mode, "consumed")) {
    take_hup();
    REQUIRE(pending(SIGHUP) == 0);
    REQUIRE(!kill(getpid(), SIGHUP));
  }
  say("%s pending before unblock\n", mode);
  REQUIRE(!pthread_sigmask(SIG_UNBLOCK, &blocked, NULL));
  _exit(1);
}

static void *replace(void *arg) {
  REQUIRE(!kill(getpid(), SIGSEGV));
  if (strcmp(mode, "process")) REQUIRE(!pthread_kill(pthread_self(), SIGHUP));
  if (!strcmp(mode, "process") || !strcmp(mode, "same")) REQUIRE(!kill(getpid(), SIGHUP));
  char *args[] = {program, mode, "after", NULL};
  char *env[] = {NULL};
  if (!strcmp(mode, "refused")) {
    REQUIRE(execve("/missing-priority-exec", args, env) == -1 && errno == ENOENT);
    finish();
  }
  execve(program, args, env);
  _exit(1);
}

static void child(const char *stage) {
#ifndef __wasi__
  // A successful exec resets dumpability.
  REQUIRE(!prctl(PR_SET_DUMPABLE, 0));
#endif
  REQUIRE(!sigemptyset(&blocked) && !sigaddset(&blocked, SIGHUP));
  REQUIRE(!sigaddset(&blocked, SIGSEGV) && !sigaddset(&blocked, SIGTERM));
  if (!strcmp(stage, "after")) finish();
  REQUIRE(!pthread_sigmask(SIG_BLOCK, &blocked, NULL));
  REQUIRE(signal(SIGSEGV, SIG_DFL) != SIG_ERR);
  REQUIRE(signal(SIGHUP, SIG_DFL) != SIG_ERR);
  if (!strcmp(mode, "main") || !strcmp(mode, "secondary"))
    REQUIRE(signal(SIGHUP, unexpected) != SIG_ERR);
  if (strcmp(mode, "secondary")) {
    replace(NULL);
    return;
  }
  REQUIRE(!pthread_kill(pthread_self(), SIGTERM));
  join(start(replace, NULL));
}

int main(int argc, char **argv) {
  REQUIRE(argc == 2 || argc == 3);
  program = argv[0];
  mode = argv[1];
  if (argc == 3) {
    child(argv[2]);
    return 1;
  }
  char *args[] = {program, mode, "before", NULL};
  char *env[] = {NULL};
  pid_t pid;
  int status;
  REQUIRE(!posix_spawn(&pid, program, NULL, NULL, args, env));
  REQUIRE(waitpid(pid, &status, 0) == pid && WIFSIGNALED(status));
#ifndef __wasi__
  REQUIRE(!WCOREDUMP(status));
#endif
  say("%s ended by %d\n", mode, WTERMSIG(status));
  return 0;
}

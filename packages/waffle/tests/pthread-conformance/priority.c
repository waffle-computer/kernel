// Each child unblocks two pending fatal defaults in one call. Its parent reports the
// terminating signal, so a normal exit with the same number cannot pass.
#include "fixture.h"
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#ifndef __wasi__
#include <sys/prctl.h>
#endif

struct pair {
  char *name;
  int first, second;
};

// Send the synchronous signal last in one case and first in the other.
static struct pair pairs[] = {
    {"hup-segv", SIGHUP, SIGSEGV},
    {"sys-term", SIGSYS, SIGTERM},
};

static void unblock(const struct pair *pair, int (*send)(int)) {
  sigset_t set, pending;
  REQUIRE(!sigemptyset(&set));
  REQUIRE(!sigaddset(&set, pair->first) && !sigaddset(&set, pair->second));
  REQUIRE(!pthread_sigmask(SIG_BLOCK, &set, NULL));
  REQUIRE(!send(pair->first) && !send(pair->second));
  REQUIRE(!sigpending(&pending));
  REQUIRE(sigismember(&pending, pair->first) == 1 && sigismember(&pending, pair->second) == 1);
  REQUIRE(!pthread_sigmask(SIG_UNBLOCK, &set, NULL));
}

static int to_process(int sig) { return kill(getpid(), sig); }
static int to_thread(int sig) { return pthread_kill(pthread_self(), sig); }

// Linux checks the thread's own set before the process set, regardless of signal number.
static int mixed(int sig) {
  if (sig == SIGHUP || sig == SIGTERM) return to_thread(sig);
  return to_process(sig);
}

static void *worker(void *arg) {
  unblock(arg, to_thread);
  return NULL;
}

static void child(const char *mode, struct pair *pair) {
#ifndef __wasi__
  REQUIRE(!prctl(PR_SET_DUMPABLE, 0));
#endif
  REQUIRE(signal(pair->first, SIG_DFL) != SIG_ERR);
  REQUIRE(signal(pair->second, SIG_DFL) != SIG_ERR);
  if (!strcmp(mode, "process")) unblock(pair, to_process);
  if (!strcmp(mode, "main")) unblock(pair, to_thread);
  if (!strcmp(mode, "mixed")) unblock(pair, mixed);
  if (!strcmp(mode, "secondary")) join(start(worker, pair));
}

static void report(char *program, char *mode, char *name) {
  char *args[] = {program, mode, name, NULL};
  char *env[] = {NULL};
  pid_t pid;
  int status;
  REQUIRE(!posix_spawn(&pid, program, NULL, NULL, args, env));
  REQUIRE(waitpid(pid, &status, 0) == pid && WIFSIGNALED(status));
#ifndef __wasi__
  REQUIRE(!WCOREDUMP(status));
#endif
  say("%s %s ended by %d\n", mode, name, WTERMSIG(status));
}

int main(int argc, char **argv) {
  REQUIRE(argc == 2 || argc == 3);
  for (size_t i = 0; i < sizeof pairs / sizeof pairs[0]; ++i) {
    if (argc == 2) report(argv[0], argv[1], pairs[i].name);
    else if (!strcmp(argv[2], pairs[i].name)) child(argv[1], &pairs[i]);
  }
  return 0;
}

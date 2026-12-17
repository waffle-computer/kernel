// Compare resource limits a child changes between fork and exec with Linux: the new program keeps
// them, and neither the parent nor its next child sees them.
// The native run must be unprivileged, since root may raise a hard limit.
#define _GNU_SOURCE
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "libc-fixture.h"
#include "libc-limit-fixture.h"

static void report(const char *who) {
  static const struct {
    const char *name;
    int resource;
  } shown[] = {{"core", RLIMIT_CORE}, {"nofile", RLIMIT_NOFILE}, {"as", RLIMIT_AS}};
  for (size_t index = 0; index < sizeof shown / sizeof *shown; index++) {
    struct limit limit;
    check(get_limit(shown[index].resource, &limit) == 0, "get limit");
    say("%s %s=%llu/%llu\n", who, shown[index].name, limit.cur, limit.max);
  }
}

static void set(int resource, unsigned long long cur, unsigned long long max) {
  struct limit limit = {cur, max};
  check(set_limit(resource, &limit) == 0, "set limit");
}

static void reap(pid_t child, const char *what) {
  int status = 0;
  check(child > 0, "fork");
  check(waitpid(child, &status, 0) == child, "wait child");
  check(WIFEXITED(status) && WEXITSTATUS(status) == 0, what);
}

// Like a shell's (ulimit -c 0; exec program).
static void limited_child(char *self) {
  set(RLIMIT_CORE, 0, 0);
  set(RLIMIT_NOFILE, 8, 16);
  set(RLIMIT_AS, 1ULL << 40, 1ULL << 41);
  struct limit raised = {1, 1};
  int result = set_limit(RLIMIT_CORE, &raised);
  say("child raise hard: %d %s\n", result, error_name(errno));
  report("child");
  char *args[] = {self, "execed", NULL};
  execv(self, args);
  _exit(127);
}

int main(int argc, char **argv) {
  if (argc > 1) {
    report(argv[1]);
    return 0;
  }
  set(RLIMIT_CORE, 1024, 4096);
  set(RLIMIT_NOFILE, 32, 64);
  set(RLIMIT_AS, 1ULL << 42, 1ULL << 43);
  pid_t child = fork();
  if (child == 0)
    limited_child(argv[0]);
  reap(child, "execed child");
  report("parent");
  child = fork();
  if (child == 0) {
    set(RLIMIT_CORE, 0, 0);
    _exit(0);
  }
  reap(child, "exiting child");
  child = fork();
  if (child == 0) {
    report("next child");
    _exit(0);
  }
  reap(child, "next child");
  return 0;
}

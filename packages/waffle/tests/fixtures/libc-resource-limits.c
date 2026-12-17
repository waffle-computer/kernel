// Compare resource limits with Linux: RLIMIT_NOFILE bounds new descriptors,
// the Linux errors for a refused change, and inheritance across spawn and exec.
// The native run must be unprivileged, since root may raise a hard limit.
#include <fcntl.h>
#include <spawn.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "libc-fixture.h"

extern char **environ;

// One limit as Linux's struct limit64 lays it out.
struct limit {
  unsigned long long cur;
  unsigned long long max;
};

#ifdef __wasi__
// Linux's resource numbers; the libc this links against declares no rlimit API.
enum { RLIMIT_CORE = 4, RLIMIT_NOFILE = 7, RLIMIT_NLIMITS = 16 };

__attribute__((import_module("runtime_proc"), import_name("prlimit"))) int
waffle_prlimit(int pid, int resource, const struct limit *next, struct limit *old);

static int limit_result(int result) {
  if (result == 0)
    return 0;
  errno = -result;
  return -1;
}

static int get_limit(int resource, struct limit *out) {
  return limit_result(waffle_prlimit(0, resource, NULL, out));
}

static int set_limit(int resource, const struct limit *next) {
  return limit_result(waffle_prlimit(0, resource, next, NULL));
}
#else
#include <sys/resource.h>

static int get_limit(int resource, struct limit *out) {
  struct rlimit limit;
  if (getrlimit(resource, &limit) != 0)
    return -1;
  *out = (struct limit){limit.rlim_cur, limit.rlim_max};
  return 0;
}

static int set_limit(int resource, const struct limit *next) {
  struct rlimit limit = {next->cur, next->max};
  return setrlimit(resource, &limit);
}
#endif

enum { soft_files = 8, hard_files = 16, past_soft = 9 };

// The error's name: musl and glibc word some strerror texts differently.
static const char *error_name(int error) {
  switch (error) {
  case 0:
    return "ok";
  case EBADF:
    return "EBADF";
  case EINVAL:
    return "EINVAL";
  case EMFILE:
    return "EMFILE";
  case EPERM:
    return "EPERM";
  default:
    return "other";
  }
}

static void report_files(const char *label) {
  struct limit limit;
  check(get_limit(RLIMIT_NOFILE, &limit) == 0, "get RLIMIT_NOFILE");
  say("%s nofile=%llu/%llu\n", label, limit.cur, limit.max);
}

// Prints a call's result and errno, read only after the call returns.
static void outcome(const char *label, int result) {
  say("%s: %d %s\n", label, result, error_name(result < 0 ? errno : 0));
}

static void refused_changes(void) {
  struct limit limit = {hard_files, hard_files + 1};
  outcome("raise hard", set_limit(RLIMIT_NOFILE, &limit));
  limit = (struct limit){hard_files, soft_files};
  outcome("soft above hard", set_limit(RLIMIT_NOFILE, &limit));
  outcome("unknown resource", get_limit(RLIMIT_NLIMITS, &limit));
}

// Every new descriptor stays below the soft limit; the next one is EMFILE.
static void fill_table(void) {
  int opened[soft_files];
  int count = 0;
  for (;;) {
    int fd = dup(STDOUT_FILENO);
    if (fd < 0) {
      say("fill: errno %s, all below soft=%d\n", error_name(errno), count > 0);
      break;
    }
    check(fd < soft_files && count < soft_files, "descriptor below the soft limit");
    opened[count++] = fd;
  }
  outcome("dup2 past soft", dup2(STDOUT_FILENO, past_soft));
  outcome("F_DUPFD past soft", fcntl(STDOUT_FILENO, F_DUPFD, past_soft));
  for (int index = 0; index < count; index++)
    check(close(opened[index]) == 0, "close filled descriptor");
}

// A descriptor above a lowered soft limit stays open and usable.
static void above_lowered_limit(void) {
  struct limit limit = {hard_files, hard_files};
  check(set_limit(RLIMIT_NOFILE, &limit) == 0, "raise soft to hard");
  int high = fcntl(STDOUT_FILENO, F_DUPFD, hard_files - 1);
  check(high == hard_files - 1, "descriptor near the hard limit");
  limit.cur = soft_files;
  check(set_limit(RLIMIT_NOFILE, &limit) == 0, "lower soft again");
  static const char line[] = "write above lowered soft: ok\n";
  check(write(high, line, sizeof line - 1) == sizeof line - 1, "write above the soft limit");
  check(close(high) == 0, "close descriptor above the soft limit");
}

static void other_resources(void) {
  struct limit limit = {0, 0};
  check(set_limit(RLIMIT_CORE, &limit) == 0, "lower RLIMIT_CORE");
  check(get_limit(RLIMIT_CORE, &limit) == 0, "get RLIMIT_CORE");
  say("core=%llu/%llu\n", limit.cur, limit.max);
}

static void run_child(char *self, char *mode) {
  char *args[] = {self, mode, NULL};
  pid_t child;
  check(posix_spawn(&child, self, NULL, NULL, args, environ) == 0, "spawn child");
  int status = 0;
  check(waitpid(child, &status, 0) == child, "wait child");
  check(WIFEXITED(status) && WEXITSTATUS(status) == 0, "child status");
}

static int child(char *self, const char *mode) {
  struct limit core;
  check(get_limit(RLIMIT_CORE, &core) == 0, "child RLIMIT_CORE");
  say("%s core=%llu/%llu\n", mode, core.cur, core.max);
  report_files(mode);
  if (strcmp(mode, "spawned") != 0)
    return 0;
  char *args[] = {self, "execed", NULL};
  execv(self, args);
  check(0, "execv");
  return 1;
}

int main(int argc, char **argv) {
  if (argc > 1)
    return child(argv[0], argv[1]);
  struct limit initial;
  check(get_limit(RLIMIT_NOFILE, &initial) == 0, "initial RLIMIT_NOFILE");
  say("initial soft<=hard: %d\n", initial.cur <= initial.max);
  struct limit lowered = {soft_files, hard_files};
  check(set_limit(RLIMIT_NOFILE, &lowered) == 0, "lower RLIMIT_NOFILE");
  report_files("lowered");
  refused_changes();
  fill_table();
  above_lowered_limit();
  other_resources();
  run_child(argv[0], "spawned");
  report_files("parent");
  return 0;
}

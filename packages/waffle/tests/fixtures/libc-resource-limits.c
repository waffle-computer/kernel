// Compare resource limits with Linux: RLIMIT_NOFILE bounds new descriptors,
// the Linux errors for a refused change, and inheritance across spawn and exec.
// The native run must be unprivileged, since root may raise a hard limit.
#define _GNU_SOURCE
#include <fcntl.h>
#include <spawn.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "libc-fixture.h"
#include "libc-limit-fixture.h"

extern char **environ;

enum { soft_files = 8, hard_files = 16, past_soft = 9, low_files = 5, missing_pid = 0x3fffffff };

static void report_files(const char *label) {
  struct rlimit limit;
  check(getrlimit(RLIMIT_NOFILE, &limit) == 0, "get RLIMIT_NOFILE");
  say("%s ", label);
  say_limit("nofile", &limit);
}

// Prints a call's result and errno, read only after the call returns.
static void outcome(const char *label, int result) {
  say("%s: %d %s\n", label, result, error_name(result < 0 ? errno : 0));
}

static void refused_changes(void) {
  struct rlimit limit = {hard_files, hard_files + 1};
  outcome("raise hard", setrlimit(RLIMIT_NOFILE, &limit));
  limit = (struct rlimit){hard_files, soft_files};
  outcome("soft above hard", setrlimit(RLIMIT_NOFILE, &limit));
  limit = (struct rlimit){soft_files, RLIM_INFINITY};
  outcome("infinite hard", setrlimit(RLIMIT_NOFILE, &limit));
  limit = (struct rlimit){RLIM_INFINITY, hard_files};
  outcome("infinite soft", setrlimit(RLIMIT_NOFILE, &limit));
  limit = (struct rlimit){RLIM_INFINITY, RLIM_INFINITY};
  outcome("infinite both", setrlimit(RLIMIT_NOFILE, &limit));
  report_files("after refusals");
  outcome("unknown resource", getrlimit(RLIMIT_NLIMITS, &limit));
}

// The process is looked up before the resource is checked.
static void missing_processes(void) {
  struct rlimit limit;
  outcome("negative pid", prlimit(-1, RLIMIT_CORE, NULL, &limit));
  outcome("missing pid", prlimit(missing_pid, RLIMIT_CORE, NULL, &limit));
  outcome("missing pid, unknown resource",
          prlimit(missing_pid, RLIMIT_NLIMITS, NULL, &limit));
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

// With no room at all, F_DUPFD's minimum is past the limit and a plain dup finds nothing free.
static void no_descriptors(void) {
  struct rlimit limit = {0, hard_files};
  check(setrlimit(RLIMIT_NOFILE, &limit) == 0, "soft limit of 0");
  outcome("F_DUPFD 0 at soft 0", fcntl(STDOUT_FILENO, F_DUPFD, 0));
  outcome("dup at soft 0", dup(STDOUT_FILENO));
  limit.rlim_cur = soft_files;
  check(setrlimit(RLIMIT_NOFILE, &limit) == 0, "restore soft limit");
}

// A descriptor above a lowered soft limit stays open and usable.
static void above_lowered_limit(void) {
  struct rlimit limit = {hard_files, hard_files};
  check(setrlimit(RLIMIT_NOFILE, &limit) == 0, "raise soft to hard");
  int high = fcntl(STDOUT_FILENO, F_DUPFD, hard_files - 1);
  check(high == hard_files - 1, "descriptor near the hard limit");
  limit.rlim_cur = soft_files;
  check(setrlimit(RLIMIT_NOFILE, &limit) == 0, "lower soft again");
  static const char line[] = "write above lowered soft: ok\n";
  check(write(high, line, sizeof line - 1) == sizeof line - 1, "write above the soft limit");
  check(close(high) == 0, "close descriptor above the soft limit");
}

static void other_resources(void) {
  struct rlimit limit = {0, 0};
  check(setrlimit(RLIMIT_CORE, &limit) == 0, "lower RLIMIT_CORE");
  check(getrlimit(RLIMIT_CORE, &limit) == 0, "get RLIMIT_CORE");
  say_limit("core", &limit);
}

static void run_child(char *self, char *mode) {
  char *args[] = {self, mode, NULL};
  pid_t child;
  check(posix_spawn(&child, self, NULL, NULL, args, environ) == 0, "spawn child");
  int status = 0;
  check(waitpid(child, &status, 0) == child, "wait child");
  check(WIFEXITED(status) && WEXITSTATUS(status) == 0, "child status");
}

// Runs self with one file action, and returns the first error of adding it or spawning with it:
// glibc refuses a bad target when the action is added, others when the child runs it.
static int spawn_redirected(char *self, int source, int target) {
  char *args[] = {self, "redirected", NULL};
  posix_spawn_file_actions_t actions;
  check(posix_spawn_file_actions_init(&actions) == 0, "init file actions");
  int error = source < 0
                  ? posix_spawn_file_actions_addopen(&actions, target, "/dev/null", O_RDONLY, 0)
                  : posix_spawn_file_actions_adddup2(&actions, source, target);
  pid_t child;
  if (error == 0)
    error = posix_spawn(&child, self, &actions, NULL, args, environ);
  check(posix_spawn_file_actions_destroy(&actions) == 0, "destroy file actions");
  if (error != 0)
    return error;
  int status = 0;
  check(waitpid(child, &status, 0) == child, "wait redirected child");
  check(WIFEXITED(status) && WEXITSTATUS(status) == 0, "redirected child status");
  return 0;
}

// File action targets are descriptor numbers of the child, bounded by the limit it starts with.
// Descriptors already open above the limit neither block a redirect nor count against it.
static void redirects(char *self) {
  struct rlimit limit = {hard_files, hard_files};
  check(setrlimit(RLIMIT_NOFILE, &limit) == 0, "raise soft to hard");
  enum { open_null = -1, source = low_files - 1, highs = 4 };
  // One descriptor stays free below the limit, for a dynamic loader.
  int opened[highs + 1] = {fcntl(STDOUT_FILENO, F_DUPFD, source)};
  check(opened[0] == source, "descriptor just below the soft limit");
  for (int index = 1; index <= highs; index++) {
    opened[index] = fcntl(STDOUT_FILENO, F_DUPFD, low_files);
    check(opened[index] >= low_files, "descriptor above the soft limit");
  }
  limit.rlim_cur = low_files;
  check(setrlimit(RLIMIT_NOFILE, &limit) == 0, "lower soft below open descriptors");
  say("adddup2 below soft: %s\n", error_name(spawn_redirected(self, source, STDOUT_FILENO)));
  say("addopen below soft: %s\n", error_name(spawn_redirected(self, open_null, STDIN_FILENO)));
  say("adddup2 at soft: %s\n", error_name(spawn_redirected(self, source, low_files)));
  say("adddup2 past soft: %s\n", error_name(spawn_redirected(self, source, hard_files + 4)));
  say("addopen at soft: %s\n", error_name(spawn_redirected(self, open_null, low_files)));
  say("addopen past soft: %s\n", error_name(spawn_redirected(self, open_null, hard_files + 4)));
  for (int index = 0; index <= highs; index++)
    check(close(opened[index]) == 0, "close redirect descriptor");
  limit.rlim_cur = soft_files;
  check(setrlimit(RLIMIT_NOFILE, &limit) == 0, "restore soft limit");
}

static int child(char *self, const char *mode) {
  if (strcmp(mode, "redirected") == 0) {
    say("redirected child runs\n");
    return 0;
  }
  struct rlimit core;
  check(getrlimit(RLIMIT_CORE, &core) == 0, "child RLIMIT_CORE");
  say("%s ", mode);
  say_limit("core", &core);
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
  struct rlimit initial;
  check(getrlimit(RLIMIT_NOFILE, &initial) == 0, "initial RLIMIT_NOFILE");
  say("initial soft<=hard: %d\n", initial.rlim_cur <= initial.rlim_max);
  struct rlimit lowered = {soft_files, hard_files};
  check(setrlimit(RLIMIT_NOFILE, &lowered) == 0, "lower RLIMIT_NOFILE");
  report_files("lowered");
  say("sysconf open max=%ld\n", sysconf(_SC_OPEN_MAX));
  refused_changes();
  missing_processes();
  fill_table();
  no_descriptors();
  above_lowered_limit();
  redirects(argv[0]);
  other_resources();
  run_child(argv[0], "spawned");
  report_files("parent");
  return 0;
}

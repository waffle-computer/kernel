#define _GNU_SOURCE
#include "fixture.h"
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <sys/stat.h>
#include <sys/wait.h>

// A new program inherits the descriptors its process has open at one moment, while other threads
// open, close and replace theirs.

/** `replaced` always holds `plain` or, opened to append, `append`. */
enum { replaced = 20, changing = 21, steady = 22 };
static const char *const plain_path = "races-plain", *const append_path = "races-append",
                         *const private_path = "races-private";
static const char *program;
static char *env[] = {NULL};
static atomic_int stopping;
enum { changers = 4 };
static pthread_t changes[changers];
/** How often each thread went through its changes. */
static atomic_int rounds[changers];

static int open_file(const char *path, int flags) {
  int fd = open(path, O_CREAT | O_RDWR | flags, 0600);
  REQUIRE(fd >= 0);
  return fd;
}

static int names(int fd, const char *path) {
  struct stat file, expected;
  REQUIRE(fstat(fd, &file) == 0 && stat(path, &expected) == 0);
  return file.st_ino == expected.st_ino;
}

static void *open_and_close(void *arg) {
  for (; !stopping; rounds[0]++) REQUIRE(close(open_file(plain_path, 0)) == 0);
  return arg;
}

static void *pipe_and_close(void *arg) {
  for (; !stopping; rounds[1]++) {
    int ends[2];
    REQUIRE(pipe(ends) == 0);
    REQUIRE(close(ends[0]) == 0 && close(ends[1]) == 0);
  }
  return arg;
}

static void *replace(void *arg) {
  int files[] = {open_file(plain_path, O_CLOEXEC), open_file(append_path, O_APPEND | O_CLOEXEC)};
  for (; !stopping; rounds[2]++) REQUIRE(dup2(files[rounds[2] % 2], replaced) == replaced);
  return arg;
}

/** `changing` is open for a new program, then closed, then private to this one, then closed. */
static void *change(void *arg) {
  int shared = open_file(plain_path, O_CLOEXEC), private = open_file(private_path, O_CLOEXEC);
  for (; !stopping; rounds[3]++) {
    REQUIRE(dup2(shared, changing) == changing);
    REQUIRE(close(changing) == 0);
    REQUIRE(dup3(private, changing, O_CLOEXEC) == changing);
    REQUIRE(close(changing) == 0);
  }
  return arg;
}

/** Wait until every thread made at least one more round of changes. */
static void await_changes(void) {
  int seen[changers];
  for (int i = 0; i < changers; i++) seen[i] = rounds[i];
  for (int i = 0; i < changers; i++)
    while (rounds[i] == seen[i]) sched_yield();
}

static void start_changes(void) {
  int file = open_file(plain_path, O_CLOEXEC);
  REQUIRE(dup2(file, replaced) == replaced && dup2(file, steady) == steady);
  changes[0] = start(open_and_close, NULL);
  changes[1] = start(pipe_and_close, NULL);
  changes[2] = start(replace, NULL);
  changes[3] = start(change, NULL);
  await_changes();
}

static void stop_changes(void) {
  stopping = 1;
  for (int i = 0; i < changers; i++) join(changes[i]);
}

static int inherited(void) {
  REQUIRE(names(steady, plain_path));
  REQUIRE(names(replaced, plain_path) || names(replaced, append_path));
  int appends = (fcntl(replaced, F_GETFL) & O_APPEND) != 0;
  REQUIRE(appends == names(replaced, append_path));
  if (fcntl(changing, F_GETFD) < 0)
    REQUIRE(errno == EBADF);
  else
    REQUIRE(names(changing, plain_path));
  return 0;
}

static int run(const char *mode) {
  char *args[] = {(char *)program, (char *)mode, NULL};
  pid_t pid;
  int status, error = posix_spawn(&pid, program, NULL, NULL, args, env);
  if (error) return error;
  REQUIRE(waitpid(pid, &status, 0) == pid);
  REQUIRE(WIFEXITED(status) && WEXITSTATUS(status) == 0);
  return 0;
}

int main(int argc, char **argv) {
  REQUIRE(argc == 2);
  program = argv[0];
  const char *mode = argv[1];
  if (!strcmp(mode, "inherited")) return inherited();
  if (!strcmp(mode, "exec-once")) {
    start_changes();
    execl(program, program, "inherited", NULL);
    REQUIRE(!"exec");
  }
  close(open_file(private_path, 0));
  close(open_file(append_path, 0));
  if (!strcmp(mode, "exec"))
    for (int i = 0; i < 20; i++) REQUIRE(run("exec-once") == 0);
  if (!strcmp(mode, "refused")) {
    start_changes();
    for (int i = 0; i < 200; i++) {
      execl("races-missing", "races-missing", NULL);
      REQUIRE(errno == ENOENT);
    }
    stop_changes();
    REQUIRE(names(steady, plain_path));
  }
  say("%s\n", mode);
  return 0;
}

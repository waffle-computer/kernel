/*
 * `try PATH ARGUMENT...` starts it with `execv` and with `posix_spawn`, and says how that ended. A shell can't do that: it
 * reads a file itself when the kernel refuses its format. With `-p` the path is looked up in PATH, with `-x` the
 * permission is asked for too.
 */
#include <signal.h>
#include <spawn.h>
#include "common.h"

extern char **environ;

static void by_exec(char **command, int looks) {
  int line[2], error = 0;
  two_ends(line);
  fcntl(line[1], F_SETFD, FD_CLOEXEC);
  pid_t child = checked(fork());
  if (child == 0) {
    if (looks) execvp(command[0], command);
    else execv(command[0], command);
    error = errno;
    _exit(write(line[1], &error, sizeof error) != sizeof error);
  }
  close(line[1]);
  ssize_t count = read(line[0], &error, sizeof error);
  close(line[0]);
  const char *end = end_of(child);
  printf("exec: %s\n", count > 0 ? error_name(error) : end);
}
static void by_spawn(char **command, int looks) {
  pid_t child;
  int error = (looks ? posix_spawnp : posix_spawn)(&child, command[0], NULL, NULL, command, environ);
  printf("spawn: %s\n", error ? error_name(error) : end_of(child));
}
int main(int count, char **args) {
  begin();
  int looks = 0;
  for (; count > 1 && args[1][0] == '-'; args++, count--) {
    if (args[1][1] == 'p') looks = 1;
    if (args[1][1] == 'x') printf("access: %s\n", answer(access(args[2], X_OK)));
  }
  if (count < 2) return 1;
  by_exec(args + 1, looks);
  by_spawn(args + 1, looks);
  return 0;
}

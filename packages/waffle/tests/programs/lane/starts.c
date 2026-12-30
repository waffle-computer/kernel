/* Starts the program that it is given, and says how that ended. */
#include <errno.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>

extern char **environ;

int main(int count, char **args) {
  if (count < 2) return 2;
  pid_t pid;
  int error = posix_spawnp(&pid, args[1], NULL, NULL, args + 1, environ);
  if (error) return printf("it cannot start: %s\n", strerror(error)), 1;
  int status = 0;
  while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
  if (WIFEXITED(status)) printf("exit %d\n", WEXITSTATUS(status));
  else printf("signal %d\n", WTERMSIG(status));
  return 0;
}

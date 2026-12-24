/* A file that `posix_spawn` opens with O_CLOEXEC is closed in the new program, also at the lowest free number. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static const char *state(int fd) { return fcntl(fd, F_GETFD) < 0 ? "closed" : "open"; }

int main(int count, char **args) {
  if (count > 1) {
    printf("with the flag at 3: %s, without it at 9: %s\n", state(3), state(9));
    return 0;
  }
  static char self[4096];
  if (readlink("/proc/self/exe", self, sizeof self - 1) <= 0) return 1;
  for (int fd = 3; fd < 20; fd++) close(fd);
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 3, "/dev/null", O_RDONLY | O_CLOEXEC, 0);
  posix_spawn_file_actions_addopen(&actions, 9, "/dev/null", O_RDONLY, 0);
  char *command[] = {args[0], "look", NULL};
  pid_t child;
  int error = posix_spawn(&child, self, &actions, NULL, command, environ);
  if (error) return printf("posix_spawn: %s\n", strerror(error)), 1;
  return waitpid(child, NULL, 0) != child;
}

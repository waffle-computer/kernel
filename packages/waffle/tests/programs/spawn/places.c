/* The group, the session and the terminal of a child of `posix_spawn`. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
static char *self, *terminal;
/* A child in a group of its own, and a number that no process has any more. */
static pid_t other, gone;

static const char *error_name(int error) {
  switch (error) {
    case EINVAL: return "EINVAL";
    case EPERM: return "EPERM";
    default: return strerror(error);
  }
}

/* The child: where it is, and whether its input is the terminal of its session. */
static int look(pid_t asked) {
  pid_t group = getpgrp(), session = getsid(0);
  const char *whose = group == getpid() ? "of its own" : group == asked ? "asked for" : "inherited";
  printf("group %s, session %s, terminal %s\n", whose, session == getpid() ? "of its own" : "inherited",
         tcgetpgrp(0) == group ? "of its own" : "of others");
  return 0;
}
static void starts(const char *what, short flags, pid_t group, int more) {
  posix_spawn_file_actions_t actions;
  posix_spawnattr_t attributes;
  char number[16];
  char *args[] = {self, number, NULL};
  pid_t child;
  snprintf(number, sizeof number, "%d", (int)other);
  posix_spawnattr_init(&attributes);
  posix_spawnattr_setflags(&attributes, flags);
  posix_spawnattr_setpgroup(&attributes, group);
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 0, terminal, O_RDWR | more, 0);
  printf("%s: ", what);
  fflush(stdout);
  int error = posix_spawn(&child, self, &actions, &attributes, args, environ);
  if (error == 0) waitpid(child, NULL, 0);
  else printf("%s\n", error_name(error));
  posix_spawn_file_actions_destroy(&actions);
  posix_spawnattr_destroy(&attributes);
}
/* It ends when the last writer of `hold` does. */
static pid_t waiting_child(int hold[2]) {
  char byte;
  pid_t child = fork();
  if (child != 0) return child;
  close(hold[1]);
  read(hold[0], &byte, 1);
  _exit(0);
}

int main(int count, char **args) {
  enum { GROUP = POSIX_SPAWN_SETPGROUP, SESSION = POSIX_SPAWN_SETSID };
  if (count > 1) return look(atoi(args[1]));
  static char path[4096];
  if (args[0][0] == '/') self = args[0];
  else if (readlink("/proc/self/exe", path, sizeof path - 1) > 0) self = path;
  else return 1;
  int master = posix_openpt(O_RDWR | O_NOCTTY), hold[2];
  if (master < 0 || grantpt(master) != 0 || unlockpt(master) != 0 || pipe2(hold, O_CLOEXEC) != 0) return 1;
  terminal = ptsname(master);
  other = waiting_child(hold);
  gone = fork();
  if (gone == 0) _exit(0);
  if (other < 0 || gone < 0 || setpgid(other, other) != 0 || waitpid(gone, NULL, 0) != gone) return 1;

  starts("nothing asked", 0, other, O_NOCTTY);
  starts("a group of its own", GROUP, 0, O_NOCTTY);
  starts("the group of another child", GROUP, other, O_NOCTTY);
  starts("a session, and the terminal it opens", SESSION, 0, 0);
  starts("a session without the terminal", SESSION, 0, O_NOCTTY);
  starts("ids reset", POSIX_SPAWN_RESETIDS, 0, O_NOCTTY);
  starts("a group that is gone", GROUP, gone, O_NOCTTY);
  starts("a negative group", GROUP, -1, O_NOCTTY);
  starts("both", GROUP | SESSION, 0, O_NOCTTY);

  close(hold[1]);
  waitpid(other, NULL, 0);
  printf("children left: %s\n", waitpid(-1, NULL, WNOHANG) < 0 && errno == ECHILD ? "none" : "some");
  return 0;
}

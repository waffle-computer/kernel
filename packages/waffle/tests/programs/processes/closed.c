/* A program that starts without some of its first three descriptors doesn't get others in their place. */
#include "common.h"
#include <signal.h>
#include <spawn.h>

enum { REPORT = 9, MASKS = 8 };
extern char **environ;

static void look(char **args) {
  char text[96];
  size_t length = (size_t)snprintf(text, sizeof text, "%s without", args[0]);
  for (int fd = 0; fd < 3; fd++)
    if (fcntl(fd, F_GETFD) < 0) length += (size_t)snprintf(text + length, sizeof text - length, " %d", fd);
  int next = open("/dev/null", O_RDONLY);
  length += (size_t)snprintf(text + length, sizeof text - length, ", the next one is %s\n", next < 3 ? "the lowest" : "above");
  for (int fd = 0; fd < next; fd++)
    if (fcntl(fd, F_GETFD) < 0) length += (size_t)snprintf(text + length, sizeof text - length, "but %d is free\n", fd);
  if (write(REPORT, text, length) != (ssize_t)length) _exit(1);
}
static void by_exec(int mask) {
  char *args[] = {"closed", "look", "exec", NULL};
  pid_t child = checked(fork());
  if (child == 0) {
    for (int fd = 0; fd < 3; fd++)
      if (mask & 1 << fd) close(fd);
    execv(path_of("closed"), args);
    _exit(1);
  }
  end_of(child);
}
static void by_spawn(int mask) {
  char *args[] = {"closed", "look", "spawn", NULL};
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  for (int fd = 0; fd < 3; fd++)
    if (mask & 1 << fd) posix_spawn_file_actions_addclose(&actions, fd);
  pid_t child;
  started(posix_spawn(&child, path_of("closed"), &actions, NULL, args, environ));
  posix_spawn_file_actions_destroy(&actions);
  end_of(child);
}
static void masks(char **args) {
  (void)args;
  static char text[TEXT];
  int line[2];
  close_others();
  two_ends(line);
  must(dup2(line[1], REPORT), "dup2");
  close(line[1]);
  for (int mask = 0; mask < MASKS; mask++) {
    by_exec(mask);
    by_spawn(mask);
  }
  close(REPORT);
  read_all(line[0], text, sizeof text);
  fputs(text, stdout);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"look", look}, {"masks", masks}, {0}}, args);
}

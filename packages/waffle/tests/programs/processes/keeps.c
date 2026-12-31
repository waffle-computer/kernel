/* A process that runs one program after the other stays the same process for everybody. */
#include "common.h"
#include <signal.h>

enum { TO_PARENT = 10, FROM_PARENT = 11, OLD_CHILD = 23, LAST = 7 };

static void say_who(const char *when) {
  char text[96];
  int length = snprintf(text, sizeof text, "%s %d %d %d %d\n", when, (int)getpid(), (int)getppid(), (int)getpgrp(), (int)getsid(0));
  if (write(TO_PARENT, text, (size_t)length) != length) _exit(FAULT);
  expect(FROM_PARENT, 'g');
}
static void third(char **args) {
  say_who("third");
  pid_t child = (pid_t)atoi(args[0]);
  printf("a child from before both: %s\n", end_of(child));
  printf("then: %s\n", news(-1, WNOHANG));
  _exit(LAST);
}
static void second(char **args) {
  say_who("second");
  char *command[] = {"another-name", "third", args[0], NULL};
  execv(path_of("keeps"), command);
  _exit(FAULT);
}
static void first(void) {
  static char number[12];
  int hold[2];
  two_ends(hold);
  pid_t child = checked(fork());
  if (child == 0) {
    close(hold[1]);
    close(TO_PARENT);
    /* It ends when the first program has gone, because exec closes the other end. */
    hear(hold[0]);
    _exit(OLD_CHILD);
  }
  close(hold[0]);
  fcntl(hold[1], F_SETFD, FD_CLOEXEC);
  say_who("first");
  snprintf(number, sizeof number, "%d", (int)child);
  char *command[] = {"keeps", "second", number, NULL};
  execv(path_of("keeps"), command);
  _exit(FAULT);
}
static void watch(char **args) {
  (void)args;
  close_others();
  /* Whoever leads a session can't move to another group, and a command that a page starts does. */
  pid_t watcher = checked(fork());
  if (watcher != 0) {
    end_of(watcher);
    return;
  }
  /* The child is in this group and leads none, so that a group of its own would be seen. */
  must(setpgid(0, 0), "setpgid");
  int up[2], down[2];
  two_ends(up);
  two_ends(down);
  pid_t child = checked(fork());
  if (child == 0) {
    must(dup2(up[1], TO_PARENT), "dup2");
    must(dup2(down[0], FROM_PARENT), "dup2");
    for (int fd = 3; fd < TO_PARENT; fd++) close(fd);
    first();
  }
  close(up[1]);
  FILE *said = fdopen(up[0], "r");
  char line[96], name[16], expected[64];
  snprintf(expected, sizeof expected, "%d %d %d %d\n", (int)child, (int)getpid(), (int)getpid(), (int)getsid(0));
  while (fgets(line, sizeof line, said)) {
    sscanf(line, "%15s", name);
    int status = 0;
    printf("%s: the same process, parent, group and session: %d, and it goes on: %d\n", name,
           strcmp(line + strlen(name) + 1, expected) == 0, waitpid(child, &status, WNOHANG) == 0);
    tell(down[1], 'g');
  }
  puts(end_of(child));
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"watch", watch}, {"second", second}, {"third", third}, {0}}, args);
}

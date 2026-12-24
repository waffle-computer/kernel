/* A spawn that swaps two descriptors of the parent, so each has to be kept while the other is put in its place. */
#include "common.h"
#include <spawn.h>

extern char **environ;
static void say_what(int fd) {
  char byte;
  int mode = fcntl(fd, F_GETFL) & O_ACCMODE;
  printf("%d: %s, ", fd, mode == O_RDONLY ? "for reading" : "for writing");
  printf("read %s, ", said(read(fd, &byte, 1)));
  printf("write %s\n", said(write(fd, "x", 1)));
}
int main(int argc, char **argv) {
  begin();
  if (argc > 1) {
    say_what(2);
    say_what(9);
    printf("nothing else came along: %d\n", !is_open(20));
    return 0;
  }
  make("in", "in");
  int out = need(open("out", O_WRONLY | O_CREAT, 0644), "out"), in = need(open("in", O_RDONLY), "in");
  need(dup2(out, 2), "dup2");
  need(dup2(in, 9), "dup2");
  close(out);
  close(in);
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, 2, 20);
  posix_spawn_file_actions_adddup2(&actions, 9, 2);
  posix_spawn_file_actions_adddup2(&actions, 20, 9);
  posix_spawn_file_actions_addclose(&actions, 20);
  char *args[] = {"spawn-swap", "child", NULL};
  pid_t child;
  started(posix_spawn(&child, "/tests/descriptors/spawn-swap", &actions, NULL, args, environ));
  printf("%s\n", news_of(child, 0));
  puts("the parent has them as before:");
  say_what(2);
  say_what(9);
  printf("out has: %s\n", text_of("out"));
}

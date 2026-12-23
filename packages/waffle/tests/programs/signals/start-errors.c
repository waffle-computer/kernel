/* Why a program doesn't start. With an argument it is a file that isn't one. */
#include "common.h"
#include <signal.h>
#include <spawn.h>
#include <sys/stat.h>

static void try(const char *what, char *path) {
  extern char **environ;
  char *args[] = {path, NULL};
  pid_t child;
  int error = posix_spawn(&child, path, NULL, NULL, args, environ);
  if (error) printf("%s: %s\n", what, error_name(error));
  else printf("%s: %s\n", what, news_of(child));
}
static void make(const char *path, int mode) {
  FILE *file = fopen(path, "w");
  fputs("this is no program\n", file);
  fclose(file);
  chmod(path, mode);
}

int main(int count, char **args) {
  begin();
  if (count > 1) {
    make("wrong", 0755);
    try("a file that is no program", "/work/wrong");
    return 0;
  }
  make("text", 0644);
  try("nothing there", "/work/nothing");
  try("a file that can't be run", "/work/text");
  try("a folder", "/work");
  printf("children to wait for: %s\n", waitpid(-1, NULL, WNOHANG) < 0 ? error_name(errno) : "some");
  return 0;
}

/*
 * The folder in which a program starts, as its first code sees it: a constructor runs before `main` and before any
 * other call of the program. `start HOW FOLDER PWD FIRST` begins the same program in FOLDER, and that one tells where
 * it is, what it reads by a short name and whether it can rename a file there.
 */
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static const char *const SELF = "/tests/start-folder/start";
static const char *const NONE = "-";
static const char *const FIRST_CALL = "START_FIRST";
extern char **environ;

struct view {
  char folder[256];
  char text[32];
  int renamed;
};
static struct view early;

static void must(int is_right, const char *what) {
  if (is_right) return;
  printf("%s: errno %d\n", what, errno);
  fflush(stdout);
  _exit(98);
}
static void write_file(const char *folder, const char *name, const char *text) {
  char path[256];
  snprintf(path, sizeof path, "%s/%s", folder, name);
  FILE *file = fopen(path, "w");
  must(file != NULL, path);
  must(fputs(text, file) >= 0 && fclose(file) == 0, path);
}
static void look(struct view *view, const char *when) {
  char from[32], to[32];
  snprintf(from, sizeof from, "%s-from", when);
  snprintf(to, sizeof to, "%s-to", when);
  if (getcwd(view->folder, sizeof view->folder) == NULL) strcpy(view->folder, "nowhere");
  int fd = open("text", O_RDONLY);
  ssize_t count = fd < 0 ? 0 : read(fd, view->text, sizeof view->text - 1);
  view->text[count > 0 ? count : 0] = 0;
  if (fd >= 0) close(fd);
  view->renamed = rename(from, to) == 0 && access(to, F_OK) == 0;
}
static void tell(const char *when, const struct view *view) {
  printf("%s: %s, reads %s, renames %d\n", when, view->folder, view->text, view->renamed);
}

__attribute__((constructor)) static void before_main(void) {
  const char *first = getenv(FIRST_CALL);
  if (first == NULL) return;
  if (strcmp(first, "chdir") == 0) must(chdir(".") == 0, "chdir");
  if (strcmp(first, "open") == 0) {
    int fd = open("text", O_RDONLY);
    must(fd >= 0 && close(fd) == 0, "open");
  }
  look(&early, "early");
}

/* What the started program does. With a folder it renames the one it is in to that, and looks again. */
static int started(const char *moves_to) {
  struct view view;
  tell("before main", &early);
  look(&view, "main");
  tell("in main", &view);
  printf("PWD: %s\n", getenv("PWD") ? getenv("PWD") : "none");
  if (moves_to == NULL) return 0;
  must(rename(view.folder, moves_to) == 0, "rename of the folder");
  look(&view, "moved");
  tell("moved", &view);
  return 0;
}
/* Files of the same name lie in the folders that a wrong start would take. */
static void prepare(const char *folder) {
  static const char *const steps[] = {"early-from", "main-from", "moved-from"};
  must(mkdir(folder, 0755) == 0 && mkdir("/tmp/forged", 0755) == 0, "mkdir");
  write_file(".", "text", "the parent's");
  write_file("/tmp/forged", "text", "the forged one");
  write_file(folder, "text", "the right one");
  for (size_t at = 0; at < sizeof steps / sizeof *steps; at++) write_file(folder, steps[at], "");
}
static void set(const char *name, const char *value) {
  must((strcmp(value, NONE) == 0 ? unsetenv(name) : setenv(name, value, 1)) == 0, name);
}

int main(int count, char **args) {
  if (count > 1 && strcmp(args[1], "started") == 0) return started(args[2]);
  must(count >= 5, "start HOW FOLDER PWD FIRST [the folder's name before the start] [and after it]");
  const char *how = args[1], *folder = args[2];
  prepare(folder);
  must(chdir(folder) == 0, "chdir");
  set("PWD", args[3]);
  must(setenv(FIRST_CALL, args[4], 1) == 0, "setenv");
  if (count > 5 && strcmp(args[5], NONE) != 0) must(rename(folder, args[5]) == 0, "rename before the start");
  char *next[] = {"start", "started", count > 6 ? args[6] : NULL, NULL};
  if (strcmp(how, "exec") == 0) must(execv(SELF, next) == 0, "execv");
  pid_t child;
  int status = 0;
  errno = posix_spawn(&child, SELF, NULL, NULL, next, environ);
  must(errno == 0, "posix_spawn");
  must(waitpid(child, &status, 0) == child, "waitpid");
  printf("status %d\n", status);
  return 0;
}

/* Starts programs from folders whose path is longer than any path may be, and from one whose name isn't text. */
#include "common.h"
#include <signal.h>
#include <spawn.h>

enum { NAME = 200, MOST_ON_LINUX = 38 };
extern char **environ;

static void start(char *path, int looks) {
  char *command[] = {path, "a", NULL};
  pid_t child;
  int error = (looks ? posix_spawnp : posix_spawn)(&child, path, NULL, NULL, command, environ);
  printf("spawn %s: %s\n", path, error ? error_name(error) : end_of(child));
  child = checked(fork());
  if (child == 0) {
    if (looks) execvp(path, command);
    else execv(path, command);
    printf("%s\n", error_name(errno));
    _exit(1);
  }
  printf("exec %s: %s\n", path, end_of(child));
}
static void start_all(void) {
  write_path("prog", "#!/tests/processes/show\n", 0755);
  must(symlink("./prog", "link-prog"), "symlink");
  start("./prog", 0);
  start("./link-prog", 0);
  setenv("PATH", ".", 1);
  start("prog", 1);
  start("/tests/processes/show", 0);
}
static void path(char **args) {
  static char name[NAME + 1];
  memset(name, 'p', NAME);
  int count = atoi(args[0]);
#ifdef __linux__
  /* Where a Linux has AppArmor, no path may be longer than 8 KiB. */
  if (count > MOST_ON_LINUX) count = MOST_ON_LINUX;
#endif
  for (int at = 0; at < count; at++) {
    must(mkdir(name, 0755), "mkdir");
    must(chdir(name), "chdir");
  }
  start_all();
  /* So that whoever cleans up has short paths. */
  for (int at = 0; at < count; at++) {
    must(chdir(".."), "chdir");
    if (at == 0) {
      must(chdir(name), "chdir");
      unlink("prog");
      unlink("link-prog");
      must(chdir(".."), "chdir");
    }
    must(rmdir(name), "rmdir");
  }
}
static void bytes(char **args) {
  (void)args;
  static char here[256];
  must(mkdir("\xff\xfe-folder", 0755), "mkdir");
  must(chdir("\xff\xfe-folder"), "chdir");
  start_all();
  must((long)(getcwd(here, sizeof here) != NULL) - 1, "getcwd");
  printf("the name is right: %d\n", strcmp(here, "/work/\xff\xfe-folder") == 0);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"path", path}, {"bytes", bytes}, {0}}, args);
}

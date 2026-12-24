/* A start that fails changes nothing for the program that asked for it. */
#include "common.h"
#include <signal.h>
#include <spawn.h>

extern char **environ;
static int kept, marked, line[2];

static const char *where(void) {
  static char path[256];
  return getcwd(path, sizeof path) ? path : error_name(errno);
}
/* Another process asks who has the lock, because one's own locks never stand in the way. */
static int is_locked(const char *path) {
  pid_t parent = getpid(), child = checked(fork());
  if (child == 0) {
    struct flock lock = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_len = 1};
    int fd = open(path, O_RDWR);
    _exit(fcntl(fd, F_GETLK, &lock) == 0 && lock.l_type == F_WRLCK && lock.l_pid == parent);
  }
  int status = 0;
  must(waitpid(child, &status, 0), "waitpid");
  return WEXITSTATUS(status);
}
static int opened_and_locked(const char *path, int flags) {
  struct flock lock = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_len = 1};
  int fd = (int)must(open(path, O_RDWR | O_CREAT | flags, 0644), path);
  must(fcntl(fd, F_SETLK, &lock), "lock");
  return fd;
}
static void state(const char *what, const char *error) {
  printf("%s: %s\n", what, error);
  printf("  in %s, files %s and %s, locks %d and %d, ", where(), answer(fcntl(kept, F_GETFD)),
         answer(fcntl(marked, F_GETFD)), is_locked("/work/kept"), is_locked("/work/marked"));
  tell(line[1], 'p');
  printf("the pipe says %c\n", hear(line[0]));
}
static void begin_state(void) {
  must(mkdir("here", 0755), "mkdir");
  must(mkdir("other", 0755), "mkdir");
  must(chdir("here"), "chdir");
  kept = opened_and_locked("/work/kept", 0);
  marked = opened_and_locked("/work/marked", O_CLOEXEC);
  two_ends(line);
}
static void by_exec(char **args) {
  (void)args;
  begin_state();
  char *command[] = {"nothing", NULL};
  const char *const paths[] = {"/work/nothing", "/work/plain", "/work/text", "/work/other", "/work/text/more"};
  for (size_t at = 0; at < sizeof paths / sizeof *paths; at++) state(paths[at], answer(execv(paths[at], command)));
}
static void by_spawn(char **args) {
  (void)args;
  begin_state();
  char *command[] = {"show", NULL};
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addclose(&actions, kept);
  posix_spawn_file_actions_adddup2(&actions, line[1], 1);
  posix_spawn_file_actions_addchdir_np(&actions, "/work/other");
  posix_spawn_file_actions_addopen(&actions, 9, "missing", O_RDONLY, 0);
  pid_t child;
  state("an action fails", error_name(posix_spawn(&child, path_of("show"), &actions, NULL, command, environ)));
  posix_spawn_file_actions_destroy(&actions);
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addclose(&actions, kept);
  posix_spawn_file_actions_addchdir_np(&actions, "/work/other");
  state("the program is missing", error_name(posix_spawn(&child, "/work/nothing", &actions, NULL, command, environ)));
  printf("children: %s\n", news(-1, WNOHANG));
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"exec", by_exec}, {"spawn", by_spawn}, {0}}, args);
}

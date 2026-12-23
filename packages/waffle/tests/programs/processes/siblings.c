/* What a thread opens belongs to all of them, so a program that another thread starts gets it. */
#include <pthread.h>
#include "common.h"
#include <signal.h>
#include <spawn.h>
#include <stdatomic.h>

enum { OPENED = 7, MARKED = 8, OUT = 9, ROUNDS = 60 };
extern char **environ;
static int out[2];

static void list(char **args) {
  (void)args;
  printf("it has%s, and 7 goes on with %c\n", open_ones(), hear(OPENED));
}
static void open_files(void) {
  close_others();
  write_path("letters", "abcdef", 0644);
  int fd = (int)must(open("letters", O_RDONLY), "open");
  must(dup2(fd, OPENED), "dup2");
  must(dup2(fd, MARKED), "dup2");
  if (fd != OPENED && fd != MARKED) close(fd);
  fcntl(MARKED, F_SETFD, FD_CLOEXEC);
  hear(OPENED);
}
static void *spawns(void *result) {
  char *command[] = {"siblings", "list", NULL};
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, out[1], 1);
  posix_spawn_file_actions_adddup2(&actions, 2, OUT);
  posix_spawn_file_actions_addclose(&actions, out[0]);
  posix_spawn_file_actions_addclose(&actions, out[1]);
  pid_t child;
  *(int *)result = posix_spawn(&child, path_of("siblings"), &actions, NULL, command, environ);
  posix_spawn_file_actions_destroy(&actions);
  if (*(int *)result == 0) puts(end_of(child));
  return NULL;
}
static void spawned(char **args) {
  (void)args;
  static char text[256];
  pthread_t thread;
  int error;
  open_files();
  two_ends(out);
  pthread_create(&thread, NULL, spawns, &error);
  pthread_join(thread, NULL);
  close(out[1]);
  read_all(out[0], text, sizeof text);
  printf("the second thread's program: %s\n%s", error_name(error), text);
  printf("then the first thread reads %c\n", hear(OPENED));
}
static void *execs(void *unused) {
  (void)unused;
  char *command[] = {"siblings", "list", NULL};
  execv(path_of("siblings"), command);
  give_up("execv");
  return NULL;
}
static void execed(char **args) {
  (void)args;
  pthread_t thread;
  open_files();
  pthread_create(&thread, NULL, execs, NULL);
  pthread_join(thread, NULL);
}

/* One thread changes what 7 is, over and over, while another starts programs. Each gets one of the states, never a mix. */
static atomic_int is_over;
static void *changes(void *unused) {
  (void)unused;
  int first = (int)must(open("first", O_RDONLY), "open"), second = (int)must(open("second", O_RDONLY | O_CLOEXEC), "open");
  while (!atomic_load(&is_over)) {
    dup2(first, OPENED);
#ifdef __linux__
    dup3(second, OPENED, O_CLOEXEC);
#else
    close(OPENED);
#endif
    close(OPENED);
  }
  return NULL;
}
static void which(char **args) {
  (void)args;
  char what = 0;
  if (fcntl(OPENED, F_GETFD) < 0) _exit(errno == EBADF ? 0 : 3);
  _exit(pread(OPENED, &what, 1, 0) == 1 && what == '1' ? 1 : 2);
}
static void raced(char **args) {
  (void)args;
  close_others();
  write_path("first", "1", 0644);
  write_path("second", "2", 0644);
  pthread_t thread;
  int seen[4] = {0};
  pthread_create(&thread, NULL, changes, NULL);
  for (int round = 0; round < ROUNDS; round++) {
    char *command[] = {"siblings", "which", NULL};
    pid_t child;
    int status = 0;
    started(posix_spawn(&child, path_of("siblings"), NULL, NULL, command, environ));
    must(waitpid(child, &status, 0), "waitpid");
    seen[WIFEXITED(status) && WEXITSTATUS(status) < 3 ? WEXITSTATUS(status) : 3]++;
  }
  atomic_store(&is_over, 1);
  pthread_join(thread, NULL);
  printf("all of them had the first file or none: %d\n", seen[0] + seen[1] == ROUNDS);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"list", list}, {"spawned", spawned}, {"execed", execed}, {"which", which},
                                     {"raced", raced}, {0}},
              args);
}

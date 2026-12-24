/* A connection in another process: after `fork`, `posix_spawn` with its actions, and `exec`. */
#include "common.h"
#include <signal.h>
#include <spawn.h>

extern char **environ;
enum { GIVEN = 7, COPY = 8 };
static char *const SELF = "/tests/sockets/inherit";
static int ends[2];

static void talks(int fd, const char *said) {
  char heard[16] = {0};
  send_all(fd, said, strlen(said));
  recv(fd, heard, sizeof heard - 1, 0);
  printf("%s hears %s\n", said, heard);
  fflush(stdout);
}
static const char *is_open(int fd) { return fcntl(fd, F_GETFD) < 0 ? error_name(errno) : "open"; }

static void forked(const char *kind) {
  connection(kind, ends);
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    close(ends[0]);
    char what = hear(ends[1]);
    tell(ends[1], what + 1);
    printf("%s: the child hears %c, then the end: %d\n", kind, what, hear(ends[1]) == 0);
    fflush(stdout);
    _exit(0);
  }
  close(ends[1]);
  tell(ends[0], 'a');
  char what = hear(ends[0]);
  close(ends[0]);
  const char *end = end_of(child);
  printf("the parent hears %c, %s\n", what, end);
}
/* The peer hears an end only when the last process that has the socket closes it. */
static void last_one(const char *kind) {
  int hold[2];
  must(pipe(hold), "pipe");
  connection(kind, ends);
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    close(hold[1]);
    hear(hold[0]);
    _exit(0);
  }
  close(hold[0]);
  close(ends[1]);
  printf("%s: an end while the child has it: %d, ", kind, comes(ends[0], AT_REST_MS));
  close(hold[1]);
  const char *end = end_of(child);
  printf("%s, then: %d\n", end, hear(ends[0]) == 0 && errno != ECONNRESET);
}
static void spawned(void) {
  connection("unix", ends);
  must(fcntl(ends[0], F_SETFD, FD_CLOEXEC), "fcntl");
  must(fcntl(ends[1], F_SETFD, FD_CLOEXEC), "fcntl");
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, ends[1], GIVEN);
  posix_spawn_file_actions_adddup2(&actions, ends[1], COPY);
  char closed[2][12];
  for (int at = 0; at < 2; at++) snprintf(closed[at], sizeof *closed, "%d", ends[at]);
  char *args[] = {SELF, "child", closed[0], closed[1], NULL};
  pid_t child;
  errno = posix_spawn(&child, SELF, &actions, NULL, args, environ);
  if (errno != 0) give_up("posix_spawn");
  close(ends[1]);
  talks(ends[0], "parent");
  printf("the end: %d, ", hear(ends[0]) == 0);
  puts(end_of(child));
}
/* What was sent before is read by the next program, and what was marked is closed. */
static void replaced(void) {
  connection("unix", ends);
  int marked = must(dup(ends[1]), "dup");
  must(fcntl(marked, F_SETFD, FD_CLOEXEC), "fcntl");
  must(dup2(ends[1], GIVEN), "dup2");
  must(dup2(ends[1], COPY), "dup2");
  close(ends[1]);
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    must(fcntl(ends[0], F_SETFD, FD_CLOEXEC), "fcntl");
    char closed[2][12];
    snprintf(closed[0], sizeof *closed, "%d", ends[0]);
    snprintf(closed[1], sizeof *closed, "%d", marked);
    char *args[] = {SELF, "child", closed[0], closed[1], NULL};
    execv(SELF, args);
    give_up("exec");
  }
  close(GIVEN);
  close(COPY);
  close(marked);
  talks(ends[0], "parent");
  printf("the end: %d, ", hear(ends[0]) == 0);
  puts(end_of(child));
}
static void child(char **args) {
  printf("not marked: %s %s, ", is_open(GIVEN), is_open(COPY));
  printf("marked: %s ", is_open(atoi(args[2])));
  printf("%s\n", is_open(atoi(args[3])));
  int type = 0;
  socklen_t length = sizeof type;
  must(getsockopt(GIVEN, SOL_SOCKET, SO_TYPE, &type, &length), "getsockopt");
  char heard[16] = {0};
  recv(GIVEN, heard, sizeof heard - 1, 0);
  printf("a stream: %d, child hears %s\n", type == SOCK_STREAM, heard);
  fflush(stdout);
  send_all(COPY, "child", 5);
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "fork") == 0) forked(args[2]);
  if (strcmp(scene, "last") == 0) last_one(args[2]);
  if (strcmp(scene, "spawn") == 0) spawned();
  if (strcmp(scene, "exec") == 0) replaced();
  if (strcmp(scene, "child") == 0) child(args);
  return 0;
}

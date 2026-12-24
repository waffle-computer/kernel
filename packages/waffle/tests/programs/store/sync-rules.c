/* What holds for a file whose writes are on the disk when they return, beside that. */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <spawn.h>
#include <unistd.h>

enum { WRITES = 100, PART = 5000 };
static volatile sig_atomic_t signals;
static void count(int signal) {
  (void)signal;
  signals++;
}
static int open_file(const char *name) {
  int fd = open(name, O_CREAT | O_RDWR | O_TRUNC | O_SYNC, 0644);
  if (fd >= 0) return fd;
  perror("open");
  exit(1);
}

/* fcntl changes O_APPEND, and leaves O_SYNC as it was. */
static void change_flags(void) {
  int fd = open_file("flags");
  fcntl(fd, F_SETFL, O_APPEND);
  int both = fcntl(fd, F_GETFL);
  fcntl(fd, F_SETFL, 0);
  int one = fcntl(fd, F_GETFL);
  printf("append is set %d and gone %d, sync stays %d %d\n", (both & O_APPEND) != 0,
         (one & O_APPEND) == 0, (both & O_SYNC) == O_SYNC, (one & O_SYNC) == O_SYNC);
  close(fd);
}
/* A signal comes every millisecond, and its handler has no SA_RESTART. */
static void write_under_signals(void) {
  static char part[PART];
  struct sigaction act = {.sa_handler = count};
  sigaction(SIGALRM, &act, 0);
  struct itimerval often = {{0, 1000}, {0, 1000}}, never = {{0, 0}, {0, 0}};
  int fd = open_file("signals"), whole = 0;
  setitimer(ITIMER_REAL, &often, 0);
  for (int i = 0; i < WRITES; i++) {
    memset(part, 'a' + i % 26, sizeof part);
    whole += write(fd, part, sizeof part) == sizeof part;
  }
  while (signals == 0) pause();
  setitimer(ITIMER_REAL, &never, 0);
  off_t end = lseek(fd, 0, SEEK_CUR);
  printf("%d of %d writes are whole, the file has %d bytes\n", whole, WRITES, (int)end);
  close(fd);
}
/* A file that posix_spawn opens for its child. */
static void spawn_with(const char *self) {
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 1, "spawned", O_CREAT | O_WRONLY | O_SYNC, 0644);
  char *argv[] = {(char *)self, "child", 0}, *env[] = {0};
  pid_t child;
  int status = -1;
  int error = posix_spawn(&child, self, &actions, 0, argv, env);
  if (error == 0) waitpid(child, &status, 0);
  printf("spawn %s, the child has the flag %d\n", error ? strerror(error) : "works",
         status == 0);
}

int main(int argc, char **argv) {
  if (argc > 1) return (fcntl(1, F_GETFL) & O_SYNC) == O_SYNC ? 0 : 1;
  change_flags();
  write_under_signals();
  int fd = open_file("nothing");
  printf("a write of nothing: %d\n", (int)write(fd, "", 0));
  close(fd);
  spawn_with(argv[0]);
  return 0;
}

/* What a program sees when the other end of a pipe goes. */
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

int main(void) {
  int ends[2];
  char buffer[8];
  signal(SIGPIPE, SIG_IGN);

  pipe(ends);
  close(ends[0]);
  ssize_t count = write(ends[1], "x", 1);
  printf("write without a reader: %zd, %s\n", count, strerror(errno));
  close(ends[1]);

  pipe(ends);
  fflush(stdout);
  if (fork() == 0) {
    close(ends[0]);
    write(ends[1], "abc", 3);
    _exit(3);
  }
  close(ends[1]);
  int status;
  wait(&status);
  printf("the child ended with %d\n", WEXITSTATUS(status));
  printf("read what it wrote: %zd\n", read(ends[0], buffer, sizeof buffer));
  printf("read at the end: %zd\n", read(ends[0], buffer, sizeof buffer));
  return 0;
}

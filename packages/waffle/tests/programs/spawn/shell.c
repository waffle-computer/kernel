/* What `system` does while the shell runs its command, and what it answers. */
#define _GNU_SOURCE
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static void says(const char *command) {
  int status = system(command);
  if (WIFEXITED(status)) printf("%s: exited with %d\n", command, WEXITSTATUS(status));
  else printf("%s: ended by %d\n", command, WTERMSIG(status));
}
static int heard;
static void hear(int signal) { heard = signal; }

int main(void) {
  setvbuf(stdout, NULL, _IONBF, 0);
  printf("there is a shell: %d\n", system(NULL) != 0);
  says("exit 3");
  says("kill -9 $$");
  says("no-such-program 2> /dev/null");
  setenv("WORD", "from the caller", 1);
  says("echo $WORD");
  /* The caller ignores SIGINT until the command has ended, and the command does not. */
  signal(SIGINT, hear);
  says("kill -INT $PPID");
  printf("heard: %d\n", heard);
  raise(SIGINT);
  printf("heard afterwards: %d\n", heard == SIGINT);
  says("kill -INT $$");
  return 0;
}

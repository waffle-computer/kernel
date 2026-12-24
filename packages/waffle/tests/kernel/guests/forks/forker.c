/* Forks once and says how that went. With an argument it says its number first, so that somebody can end it meanwhile. */
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc > 1) printf("%d\n", (int)getpid());
  fflush(stdout);
  pid_t child = fork();
  if (child < 0) {
    printf("no child: %s\n", strerror(errno));
    return 1;
  }
  if (child == 0) {
    puts("child");
    fflush(stdout);
    _exit(3);
  }
  int status = 0;
  if (waitpid(child, &status, 0) != child) return 2;
  printf("parent of %d\n", WEXITSTATUS(status));
  return 0;
}

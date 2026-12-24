/* Does with the graphics card what its arguments say, one after the other, and prints what came of each. */
#include "card-steps.h"
#include <sys/wait.h>

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "exec")) {
      argv[i] = argv[0];
      execv("/usr/bin/card", argv + i);
      return 1;
    }
    if (!strcmp(argv[i], "fork")) {
      int status = 0;
      pid_t child = fork();
      if (child == 0) { puts("child"); continue; }
      waitpid(child, &status, 0);
      return WEXITSTATUS(status);
    }
    printf("%s %d\n", argv[i], step(argv[i]));
  }
  return 0;
}

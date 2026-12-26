/* Does with the graphics card what its arguments say, one after the other, and prints what came of each. "child" begins one that
   computes until this process is gone, and "to" goes on with the program that the rest names. */
#include "card-steps.h"
#include <sys/wait.h>

static void compute_while(pid_t parent) {
  volatile uint32_t sum = 0;
  while (getppid() == parent)
    for (uint32_t i = 0; i < 1000000; i++) sum += i;
}
int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "exec")) {
      argv[i] = argv[0];
      execv("/usr/bin/card", argv + i);
      return 1;
    }
    if (!strcmp(argv[i], "to")) {
      execv(argv[i + 1], argv + i + 1);
      return 1;
    }
    if (!strcmp(argv[i], "fork")) {
      int status = 0;
      pid_t child = fork();
      if (child == 0) { puts("child"); continue; }
      waitpid(child, &status, 0);
      return WEXITSTATUS(status);
    }
    if (!strcmp(argv[i], "child")) {
      pid_t parent = getpid();
      pid_t child = fork();
      if (child < 0) return 1;
      if (child == 0) { compute_while(parent); _exit(0); }
      continue;
    }
    printf("%s %d\n", argv[i], step(argv[i]));
  }
  return 0;
}

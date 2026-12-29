/* One byte out and back. Each process needs the other to run before its next turn. */
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

static int exchange(int in, int out, int turns, int first) {
  for (int i = 0; i < turns; i++) {
    unsigned char expected = (unsigned char)i, byte;
    if (first && write(out, &expected, 1) != 1) return 1;
    if (read(in, &byte, 1) != 1 || byte != expected) return 1;
    if (!first && write(out, &byte, 1) != 1) return 1;
  }
  return 0;
}

int main(int argc, char **argv) {
  int there[2], back[2], status;
  if (argc != 2 || pipe(there) || pipe(back)) return 1;
  int turns = atoi(argv[1]);
  pid_t child = fork();
  if (child < 0) return 1;
  if (!child) {
    close(there[1]);
    close(back[0]);
    _exit(exchange(there[0], back[1], turns, 0));
  }
  close(there[0]);
  close(back[1]);
  int failed = exchange(back[0], there[1], turns, 1);
  close(there[1]);
  close(back[0]);
  if (waitpid(child, &status, 0) != child || status || failed) return 1;
  return printf("%d\n", turns) < 0;
}

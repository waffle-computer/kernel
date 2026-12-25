/* `waits` reads a line in a library's constructor, and `waits WHAT` lets the library do something else afterwards. */
#include "core.h"
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

char first_line[100];
volatile sig_atomic_t rang;
static void ring(int signal) { rang = signal; }

int main(int count, char **words) {
  printf("the constructor read: %s\n", first_line);
  fflush(stdout);
  if (count < 2) return 0;
  struct sigaction action = {.sa_handler = ring};
  sigaction(SIGALRM, &action, 0);
  sigaction(SIGUSR1, &action, 0);
  if (strcmp(words[1], "signal") == 0) alarm(1);
  plugins[0]->work();
  if (rang == SIGALRM) puts("the alarm rang while the library was at work");
  return 0;
}

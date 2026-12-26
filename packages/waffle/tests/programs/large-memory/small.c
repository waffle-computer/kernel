/* A program with threads and the usual memory. `small next` goes on as a large one. */
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static void *same(void *given) { return given; }

int main(int count, char **args) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (count > 1 && !strcmp(args[1], "next")) {
    puts("small goes on as high");
    execlp("high", "high", "next", NULL);
    return 9;
  }
  pthread_t thread;
  void *left = NULL;
  if (pthread_create(&thread, NULL, same, args) || pthread_join(thread, &left) || left != args) return 1;
  puts("small is here");
  return 0;
}

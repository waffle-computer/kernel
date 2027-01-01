/* `exit` in one thread while another one is inside a call of stdio: reading a file, writing one, or waiting for input. */
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static atomic_int calls;
static FILE *stream;

static void *reads(void *nothing) {
  for (;;) {
    if (getc(stream) == EOF) rewind(stream);
    calls++;
  }
  return nothing;
}
static void *writes(void *nothing) {
  for (;;) {
    putc('w', stream);
    calls++;
  }
  return nothing;
}
static void *waits(void *nothing) {
  calls = 1 << 20;
  getc(stdin);
  return nothing;
}

int main(int count, char **words) {
  void *(*work)(void *) = strcmp(words[1], "reads") == 0 ? reads : strcmp(words[1], "writes") == 0 ? writes : waits;
  stream = work == waits ? stdin : fopen(words[2], work == reads ? "r" : "w");
  if (stream == NULL) return 97;
  pthread_t thread;
  if (pthread_create(&thread, NULL, work, NULL) != 0) return 98;
  while (calls < 10000) usleep(100);
  if (work == waits) usleep(50000);
  printf("%s, then exit", words[1]);
  exit(7);
}

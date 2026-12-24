/* busy-thread WHAT FD: a thread works until somebody ends the program, and the first one waits for it. */
#define MOVED ((size_t)200 << 20)
#include "work.h"
#include <pthread.h>

static char **words;
static void *thread(void *unused) {
  work(words[1], atoi(words[2]));
  return unused;
}
int main(int count, char **args) {
  pthread_t id;
  if (count < 3) return 2;
  words = args;
  if (pthread_create(&id, NULL, thread, NULL) != 0) return 1;
  return pthread_join(id, NULL);
}

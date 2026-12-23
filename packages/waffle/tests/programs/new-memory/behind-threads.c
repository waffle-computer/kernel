/* In a memory that its threads share. */
#include "behind.h"
#include <pthread.h>

static void *nothing(void *unused) { return unused; }
int main(int count, char **words) {
  pthread_t thread;
  pthread_create(&thread, NULL, nothing, NULL);
  pthread_join(thread, NULL);
  return behind(count, words);
}

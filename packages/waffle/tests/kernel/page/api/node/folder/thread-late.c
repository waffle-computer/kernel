/* Says that it runs, and starts a thread only once it is told to. */
#include <pthread.h>
#include <stdio.h>

static void *says(void *unused) {
  (void)unused;
  puts("a thread");
  return NULL;
}
int main(void) {
  char line[8];
  pthread_t thread;
  puts("ready");
  fflush(stdout);
  if (!fgets(line, sizeof line, stdin)) return 1;
  if (pthread_create(&thread, NULL, says, NULL)) return puts("no thread"), 1;
  pthread_join(thread, NULL);
  return 0;
}

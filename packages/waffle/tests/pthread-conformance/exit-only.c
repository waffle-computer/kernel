// No create reference or forced thread entry. The shared command must run as a singleton.
#include <pthread.h>
#include "../fixtures/libc-fixture.h"

static void clean(void *arg) { say("cleanup %d\n", *(int *)arg); }

int main(int argc, char **argv) {
  check(argc == 2, "mode");
  int value = 42;
  pthread_cleanup_push(clean, &value);
  pthread_exit(&value);
  pthread_cleanup_pop(0);
  return 1;
}

/* A program with threads that has a large memory from the beginning. */
#include "behind.h"
#include <pthread.h>

enum { ROOM = 32 * MIB, WORDS = 1 << 16 };
static char room[ROOM];
#define FOUR(n) n, n + 1, n + 2, n + 3
#define SIXTEEN(n) FOUR(n), FOUR(n + 4), FOUR(n + 8), FOUR(n + 12)
static const volatile int words[WORDS] = {SIXTEEN(1), SIXTEEN(17), [WORDS - 1] = 7};
static void *nothing(void *unused) { return unused; }

int main(void) {
  pthread_t thread;
  int sum = 0;
  for (int at = 0; at < WORDS; at++) sum += words[at];
  printf("its data: %d\n", sum);
  printf("%zu bytes are not zero\n", count_marks(room, ROOM));
  pthread_create(&thread, NULL, nothing, NULL);
  pthread_join(thread, NULL);
  return 0;
}

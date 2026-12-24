/* A program with threads that has a large memory from the beginning. It then runs what its words say, while it still has that memory. */
#include "marks.h"
#include <pthread.h>
#include <spawn.h>
#include <sys/wait.h>

extern char **environ;

enum { ROOM = 32 * MIB, WORDS = 1 << 16 };
static char room[ROOM];
#define FOUR(n) n, n + 1, n + 2, n + 3
#define SIXTEEN(n) FOUR(n), FOUR(n + 4), FOUR(n + 8), FOUR(n + 12)
static const volatile int numbers[WORDS] = {SIXTEEN(1), SIXTEEN(17), [WORDS - 1] = 7};
static void *nothing(void *unused) { return unused; }

static int run(char **words) {
  pid_t child;
  int status = 0;
  if (posix_spawnp(&child, words[0], NULL, NULL, words, environ)) return 127;
  waitpid(child, &status, 0);
  return WEXITSTATUS(status);
}

int main(int count, char **words) {
  pthread_t thread;
  int sum = 0;
  for (int at = 0; at < WORDS; at++) sum += numbers[at];
  printf("its data: %d\n", sum);
  printf("%zu bytes are not zero\n", count_marks(room, ROOM));
  pthread_create(&thread, NULL, nothing, NULL);
  pthread_join(thread, NULL);
  fflush(stdout);
  return count > 1 ? run(words + 1) : 0;
}

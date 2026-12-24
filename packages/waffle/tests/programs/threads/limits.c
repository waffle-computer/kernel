/* How many threads there may be, and that one that has ended makes room for the next. */
#include "common.h"
#include <pthread.h>
#include <signal.h>
#include <sys/resource.h>

enum { MOST = 40, OURS = 32, FIRST_LIMIT = 12, MORE = 3, ROUNDS = 100, TRIES = 5000 };
static pthread_t threads[MOST];
static int running;
static atomic_int leaves;

static void *stays(void *arg) {
  intptr_t number = (intptr_t)arg;
  while (leaves <= number) rest(2);
  return arg;
}
/* Starts threads until one is refused, and answers with what. */
static const char *fill_threads(void) {
  while (running < MOST) {
    int error = pthread_create(&threads[running], NULL, stays, (void *)(intptr_t)running);
    if (error != 0) return error_name(error);
    running++;
  }
  return "no limit";
}
static void end_all(void) {
  leaves = MOST;
  while (running > 0) pthread_join(threads[--running], NULL);
  leaves = 0;
}
static int set_limit(rlim_t soft, rlim_t hard) { return setrlimit(RLIMIT_NPROC, &(struct rlimit){soft, hard}); }

/* Linux counts all that the user runs, so only the difference between two limits is the same everywhere. */
static void lowered(void) {
  must(set_limit(FIRST_LIMIT, FIRST_LIMIT + MORE), "setrlimit");
  const char *refused = fill_threads();
  int first = running;
  printf("the limit: %s, some run: %d, ", refused, first > 0 && first < FIRST_LIMIT);
  must(set_limit(FIRST_LIMIT + MORE, FIRST_LIMIT + MORE), "setrlimit");
  refused = fill_threads();
  printf("with a higher one %d more, then %s\n", running - first, refused);
  printf("above the highest: %s, ", answer(set_limit(FIRST_LIMIT, FIRST_LIMIT + MORE + 1)));
  printf("the wrong way round: %s\n", answer(set_limit(FIRST_LIMIT, FIRST_LIMIT - 1)));
  end_all();
}
static void *ends_at_once(void *arg) { return arg; }
/* Tries again while there is no place: `slots` in `older/` asks whether it is free at once. */
static int follows(void) {
  pthread_t next;
  for (int at = 0; at < TRIES; at++) {
    int error = pthread_create(&next, NULL, ends_at_once, NULL);
    if (error == 0) return pthread_join(next, NULL) == 0;
    if (error != EAGAIN) return 0;
    rest(1);
  }
  return 0;
}
static void most(void) {
  const char *refused = fill_threads();
  printf("threads beside the first: %d, then %s\n", running, refused);
  leaves = 1;
  pthread_join(threads[0], NULL);
  int right = 0;
  while (right < ROUNDS && follows()) right++;
  threads[0] = threads[--running];
  printf("one ends, and %d follow in its place\n", right);
  end_all();
}
static void processors(void) {
  long count = sysconf(_SC_NPROCESSORS_ONLN);
  printf("processors: %d\n", count >= 1 && count <= sysconf(_SC_NPROCESSORS_CONF));
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "lowered") == 0) lowered();
  if (strcmp(scene, "most") == 0) most();
  if (strcmp(scene, "processors") == 0) processors();
  return 0;
}

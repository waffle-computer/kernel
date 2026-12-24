/* What the programs of this folder have in common. Each names <pthread.h> and <signal.h> itself: the build looks there. */
#include "../sockets/common.h"
#include <pthread.h>
#include <stdatomic.h>

static inline pthread_t start(void *(*work)(void *), void *arg) {
  pthread_t thread;
  errno = pthread_create(&thread, NULL, work, arg);
  if (errno != 0) give_up("pthread_create");
  return thread;
}
/* Waits for what another thread says. A case that would hang without it ends instead. */
static inline void until(atomic_int *value, int wanted) {
  for (int64_t end = now_ms() + PATIENCE_MS; *value != wanted;) {
    if (now_ms() > end) give_up("another thread");
    rest(1);
  }
}

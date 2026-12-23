/* A second thread that does what the first one asks. Each program that uses this includes <pthread.h> itself. */
#include "common.h"
#include <pthread.h>
#include <stdatomic.h>

struct helper {
  pthread_t thread;
  _Atomic(void (*)(void)) work;
  atomic_int is_there, is_over;
};
static void *help(void *arg) {
  struct helper *self = arg;
  self->is_there = 1;
  while (!self->is_over) {
    void (*work)(void) = self->work;
    if (work) {
      work();
      self->work = NULL;
    }
    usleep(500);
  }
  return NULL;
}
/* It begins with the mask that the caller has now. The C library holds signals back until it runs. */
static inline void begin_helper(struct helper *self) {
  pthread_create(&self->thread, NULL, help, self);
  while (!self->is_there) usleep(500);
}
static inline void ask(struct helper *self, void (*work)(void)) {
  self->work = work;
  while (self->work) usleep(500);
}
static inline void end_helper(struct helper *self) {
  self->is_over = 1;
  pthread_join(self->thread, NULL);
}
static inline int becomes(atomic_int *value, int wanted) {
  for (int waited = 0; waited < PATIENCE_MS; waited++) {
    if (*value == wanted) return 1;
    usleep(1000);
  }
  return 0;
}

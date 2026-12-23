/* A second thread that does what the first one asks. A program that uses this includes <pthread.h> itself. */
#include "common.h"
#include <pthread.h>
#include <stdatomic.h>

static struct {
  pthread_t thread;
  int asked[2], done[2];
  void (*work)(void);
} helper;
static void *help(void *arg) {
  while (hear(helper.asked[0])) {
    helper.work();
    tell(helper.done[1], 'd');
  }
  return NULL;
}
static void begin_helper(void) {
  need(pipe(helper.asked), "pipe");
  need(pipe(helper.done), "pipe");
  errno = pthread_create(&helper.thread, NULL, help, NULL);
  if (errno) give_up("pthread_create");
}
/* The other thread begins with it, and this one goes on. */
static void ask(void (*work)(void)) {
  helper.work = work;
  tell(helper.asked[1], 'a');
}
static int is_done(int ms) { return comes(helper.done[0], ms); }
static void await_done(void) {
  if (!is_done(PATIENCE_MS)) {
    puts("the other thread never comes back");
    fflush(stdout);
    _exit(97);
  }
  hear(helper.done[0]);
}
static void let(void (*work)(void)) {
  ask(work);
  await_done();
}
static void end_helper(void) {
  close(helper.asked[1]);
  pthread_join(helper.thread, NULL);
}

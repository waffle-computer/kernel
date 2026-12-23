/* A second thread that does what the first one asks. A program that uses this includes <pthread.h> itself. */
#include "common.h"
#include <pthread.h>
#include <stdatomic.h>

static struct {
  pthread_t thread;
  int asked[2], done[2];
  void (*work)(void);
  atomic_int has_begun;
} helper;
static void *help(void *arg) {
  helper.has_begun = 1;
  while (hear(helper.asked[0])) {
    helper.work();
    tell(helper.done[1], 'd');
  }
  return NULL;
}
static void start_helper(void) {
  need(pipe(helper.asked), "pipe");
  need(pipe(helper.done), "pipe");
  helper.has_begun = 0;
  errno = pthread_create(&helper.thread, NULL, help, NULL);
  if (errno) give_up("pthread_create");
  while (!helper.has_begun) continue;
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
  close(helper.asked[0]);
  close(helper.done[0]);
  close(helper.done[1]);
}
static atomic_int is_counting, counted;
static void counts(void) {
  while (is_counting) counted++;
}
/* Whether this thread sees the other one move while it makes no call itself. */
static int is_beside(void) {
  enum { LOOKS = 100000 };
  is_counting = 1;
  counted = 0;
  ask(counts);
  while (!counted) continue;
  int moves = 0;
  for (int look = 0, last = counted; look < LOOKS; look++) {
    int now = counted;
    moves += now != last;
    last = now;
  }
  is_counting = 0;
  await_done();
  return moves > LOOKS / 1000;
}
/*
 * The kernel may run both threads in one Worker, and leave them there. Then they take turns, and one never sees what the
 * other has done half. That happens when no other Worker is ready, so a later thread has a better chance.
 */
static void begin_helper(void) {
  for (int each = 0; each < 100; each++) {
    start_helper();
    if (is_beside()) return;
    end_helper();
  }
  puts("both threads never run at once");
  fflush(stdout);
  _exit(97);
}

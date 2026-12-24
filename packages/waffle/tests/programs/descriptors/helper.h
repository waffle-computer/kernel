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
static void (*work_beside)(void);
static void counts(void) {
  while (is_counting) counted++;
  if (work_beside) work_beside();
}
/*
 * The other thread counts from here on. Does this one see it move while it makes no call itself? Two that take turns see
 * it once in each turn. One that is without a core for a moment moves again soon, so this looks for longer than that.
 */
static int is_beside(void) {
  enum { MOVES = 1000, LOOKS = 10000, LOOK_MS = 50 };
  is_counting = 1;
  counted = 0;
  ask(counts);
  while (!counted) continue;
  long long end = clock_ms() + LOOK_MS;
  int moves = 0, last = counted;
  do {
    for (int look = 0; look < LOOKS && moves < MOVES; look++) {
      int now = counted;
      moves += now != last;
      last = now;
    }
  } while (moves < MOVES && clock_ms() < end);
  return moves >= MOVES;
}
static void go_on_with(void (*work)(void)) {
  work_beside = work;
  is_counting = 0;
}
/*
 * The other thread begins with it, and runs at the same time as this one. The kernel may run both in one Worker, or on one
 * core, and leave them there. Then they take turns, and one never sees what the other has done half. So this tries
 * another thread until one is seen to move. That one doesn't sleep before it begins, because it could wake up elsewhere.
 * On a busy computer two Workers can share a core for good, while others share the rest. So this thread sleeps while the
 * other one counts, and the computer has to divide its cores anew.
 */
enum { SHARED_CORE_MS = 50 };
static void ask_beside(void (*work)(void)) {
  long long end = clock_ms() + MEETING_MS;
  while (clock_ms() < end) {
    if (is_beside()) {
      go_on_with(work);
      return;
    }
    rest(SHARED_CORE_MS);
    go_on_with(NULL);
    await_done();
    end_helper();
    start_helper();
  }
  puts("both threads never run at once");
  fflush(stdout);
  _exit(97);
}
static void begin_helper(void) {
  start_helper();
  ask_beside(NULL);
  await_done();
}

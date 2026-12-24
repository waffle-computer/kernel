/* Waiting for a word in the memory of a group: one process waits, and another wakes it. */
#include "group.h"

struct place {
  _Atomic int32_t word, begun, over;
};
static struct place place;
static const char *const ANSWERS[] = {"woken", "another value", "time is over"};

static void say_answer(const char *what, int answer) {
  struct line line = {.length = 0};
  add(&line, what);
  add(&line, ": ");
  if (answer < 0) add_number(&line, answer);
  else add(&line, ANSWERS[answer]);
  add(&line, "\n");
  write_all(line.text, line.length);
}
/* Nobody can see from outside that somebody sleeps by now. So it goes on until the wake finds one. */
static int wake_one(void) {
  int count = 0;
  for (int left = PATIENCE_MS; count == 0 && left > 0; left--) {
    count = wake_at(&place.word, 1);
    if (count == 0) rest(1);
  }
  return count;
}

static int wait_there(uintptr_t at) {
  struct place *shared = (struct place *)at;
  shared->begun++;
  enum answer answer = wait_at(&shared->word, 0, FOREVER);
  shared->over++;
  return answer;
}
/* The other way round: the first one sleeps, and a member changes the word and wakes it. */
static int call(uintptr_t at) {
  struct place *shared = (struct place *)at;
  shared->word = 1;
  int woken = 0;
  for (int left = PATIENCE_MS; woken == 0 && !shared->over && left > 0; left--) {
    woken = wake_at(&shared->word, 1);
    if (woken == 0) rest(1);
  }
  return 0;
}
static int both(uintptr_t unused) {
  int pid = start_member("wait", (uintptr_t)&place);
  say_number("woken by the first one", wake_one());
  say_answer("the member", ended(pid));
  say_answer("a word with another value", wait_at(&place.word, 5, FOREVER));
  say_answer("nobody calls", wait_at(&place.word, 0, 20));

  place.over = 0;
  pid = start_member("call", (uintptr_t)&place);
  int answer = wait_at(&place.word, 0, FOREVER);
  place.over++;
  say_whether("the first one goes on when a member calls", answer == WOKEN || answer == OTHER_VALUE);
  say_number("the member ended with", ended(pid));
  return 0;
}

/* As many are woken as were asked for, and nobody twice. */
static int several(uintptr_t unused) {
  enum { ALL = 4 };
  int pids[ALL];
  for (int i = 0; i < ALL; i++) pids[i] = start_member("wait", (uintptr_t)&place);
  while (place.begun < ALL) rest(1);
  int first = 0;
  /* Two at most, also when one of them comes later. */
  while (first < 2) first += wake_at(&place.word, 2 - first);
  while (place.over < 2) rest(1);
  rest(100);
  say_number("asked for two, over", place.over);
  int others = 0;
  while (others < ALL - 2) others += wake_at(&place.word, 1000);
  say_number("asked for all, woken", others);
  int wrong = 0;
  for (int i = 0; i < ALL; i++) wrong += ended(pids[i]) != WOKEN;
  say_number("wrong answers", wrong);
  say_number("nobody is left to wake", wake_at(&place.word, 1000));
  return 0;
}

/* The same address in another memory is another word. */
static int wait_shortly(uintptr_t at) { return wait_at((_Atomic int32_t *)at, 0, 1000); }
static int elsewhere(uintptr_t unused) {
  int pid = start_stranger("wait-shortly", (uintptr_t)&place.word);
  int woken = 0;
  for (int i = 0; i < 50; i++) {
    woken += wake_at(&place.word, 1);
    rest(10);
  }
  say_number("woken in another group", woken);
  say_answer("the one in the other group", ended(pid));
  return 0;
}

/* Who is ended while it waits is no longer among those who can be woken. */
static int ends(uintptr_t unused) {
  for (int signal = KILL; signal <= TERMINATE; signal += TERMINATE - KILL) {
    place.begun = 0;
    int pid = start_member("wait", (uintptr_t)&place);
    until_other_than(&place.begun, 0);
    rest(50);
    send(pid, signal);
    say_number("ended while it waited", ended(pid));
    say_number("left to wake", wake_at(&place.word, 1000));
  }
  int pid = start_member("wait", (uintptr_t)&place);
  say_number("another one is woken", wake_one());
  say_answer("it", ended(pid));
  return 0;
}

#ifdef __wasm__
static _Atomic int64_t wide = 1LL << 40;
static int wait_wide(uintptr_t at) { return futex_wait64((_Atomic int64_t *)at, 1LL << 40, FOREVER); }
static int wides(uintptr_t unused) {
  say_answer("only the upper half is another", futex_wait64(&wide, 1LL << 41, FOREVER));
  say_answer("nobody calls", futex_wait64(&wide, 1LL << 40, 20000000));
  int pid = start_member("wait-wide", (uintptr_t)&wide);
  int woken = 0;
  while (woken == 0) {
    woken = futex_wake(&wide, 1);
    if (woken == 0) rest(1);
  }
  say_answer("the member", ended(pid));
  say_answer("an address that is not a multiple of 4", futex_wait32((_Atomic int32_t *)((uintptr_t)&wide + 2), 0, 0));
  return 0;
}
#else
static int wait_wide(uintptr_t at) { return 1; }
static int wides(uintptr_t unused) { return say("Linux waits only for 32 bits"), 1; }
#endif

const struct job jobs[] = {
    {"both", both},           {"wait", wait_there}, {"call", call},           {"several", several},
    {"elsewhere", elsewhere}, {"ends", ends},       {"wait-shortly", wait_shortly},
    {"wides", wides},         {"wait-wide", wait_wide},
    {0},
};

/* Memory that a member asks for: how much it gets, what is in it, and who has it after the member has ended. */
#include "group.h"

#ifdef __wasm__
/* Marks each page, or counts those that don't have the mark at both ends. */
static void mark(int first, int count, unsigned char mark) {
  for (int page = first; page < first + count; page++) {
    unsigned char *at = (unsigned char *)(uintptr_t)((uint32_t)page * PAGE);
    at[0] = at[PAGE - 1] = mark;
  }
}
static int others_than(int first, int count, unsigned char mark) {
  int others = 0;
  for (int page = first; page < first + count; page++) {
    unsigned char *at = (unsigned char *)(uintptr_t)((uint32_t)page * PAGE);
    others += at[0] != mark || at[PAGE - 1] != mark;
  }
  return others;
}

struct meeting {
  _Atomic int32_t here, go;
};
static int take(uintptr_t at) {
  struct meeting *meeting = (struct meeting *)at;
  int first = group_grow(10);
  say_number("the member's pages that are not zero", others_than(first, 10, 0));
  mark(first, 10, 2);
  meeting->here = 1;
  until_other_than(&meeting->go, 0);
  return others_than(first, 10, 2);
}
static int grow(uintptr_t unused) {
  static struct meeting meeting;
  int first = group_grow(3);
  say_whether("there are pages", first > 0);
  say_number("pages that are not zero", others_than(first, 3, 0));
  mark(first, 3, 1);
  int pid = start_member("take", (uintptr_t)&meeting);
  until_other_than(&meeting.here, 0);
  int second = group_grow(1);
  say_number("the next page is not zero", others_than(second, 1, 0));
  mark(second, 1, 1);
  meeting.go = 1;
  say_number("the member's pages that have changed", ended(pid));
  say_number("the first one's pages that have changed", others_than(first, 3, 1) + others_than(second, 1, 1));
  say_number("more than there can be", group_grow(PAGE));
  say_whether("and then a few", group_grow(2) > 0);
  return 0;
}

/* 1,000 pages for each of 100 members are more than a memory has, so the pages of an ended one are used again. */
enum { MANY = 1000 };
static int use(uintptr_t how) {
  int first = group_grow(MANY);
  if (first < 0) return 3;
  if (others_than(first, MANY, 0) > 0) return 4;
  mark(first, MANY, 5);
  if (how == 1) __builtin_trap();
  while (how == 2) checkpoint();
  while (how == 3) rest(PATIENCE_MS);
  return 0;
}
static int again(uintptr_t unused) {
  int wrong = 0;
  for (int round = 0; round < 100; round++) {
    int status = ended(start_member("use", 0));
    if (status != 0) say_number("a member ended with", status);
    wrong += status != 0;
  }
  say_number("members of 100 without 1,000 empty pages", wrong);
  return 0;
}
/* The same when they don't end by themselves. */
static int after_ends(uintptr_t unused) {
  int wrong = 0;
  for (int round = 0; round < 100; round++) {
    int how = 1 + round % 3;
    int pid = start_member("use", how);
    if (how > 1) {
      rest(20);
      send(pid, KILL);
    }
    int status = ended(pid);
    if (status < 128) say_number("a member ended with", status);
    wrong += status < 128;
  }
  int first = group_grow(MANY);
  say_number("members of 100 without pages", wrong);
  say_number("the first one gets as many, not zero", others_than(first, MANY, 0));
  return 0;
}
/* The memory of a group is there for the next one. Each of these is a group with a member. */
static int begin(uintptr_t unused) {
  int first = group_grow(MANY);
  if (first < 0 || others_than(first, MANY, 0) > 0) return 3;
  mark(first, MANY, 6);
  return ended(start_member("use", 0));
}
static int groups(uintptr_t unused) {
  int wrong = 0;
  for (int round = 0; round < 100; round++) wrong += ended(start_stranger("begin", 0)) != 0;
  say_number("groups of 100 without empty pages", wrong);
  return 0;
}
const struct job jobs[] = {
    {"grow", grow},     {"take", take},   {"again", again}, {"use", use}, {"after-ends", after_ends},
    {"groups", groups}, {"begin", begin}, {0},
};
#else
const struct job jobs[] = {{0}};
#endif

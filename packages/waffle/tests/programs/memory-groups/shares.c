/* What members of a group share and what each has for itself, and how a member can end. */
#include "group.h"

static _Atomic int32_t word = 42;

/* A member gets the address of a word, reads it and changes it. */
static int change(uintptr_t at) {
  _Atomic int32_t *shared = (_Atomic int32_t *)at;
  say_number("the member reads", *shared);
  *shared = 43;
  return 7;
}
static int together(uintptr_t unused) {
  int status = ended(start_member("change", (uintptr_t)&word));
  say_number("it ended with", status);
  say_number("the first one reads", word);
  return 0;
}
/* The same without the flag: the program has its own memory, also at this address. */
static int overwrite(uintptr_t at) {
  *(_Atomic int32_t *)at = 1;
  return 0;
}
static int apart(uintptr_t unused) {
  say_number("the stranger ended with", ended(start_stranger("overwrite", (uintptr_t)&word)));
  say_number("the first one still reads", word);
  return 0;
}

/* Values, addresses in the memory, functions in the table and the stack belong to one member. */
static int counter = 7;
static const char *greeting = "hello";
static int twice(int number) { return number * 2; }
static int thrice(int number) { return number * 3; }
static int (*volatile operation)(int) = twice;
struct meeting {
  _Atomic int32_t here, go;
  _Atomic uint32_t counter_at, stack_at;
};
__attribute__((noinline)) static int fill_stack(int byte, int depth) {
  volatile unsigned char room[2000];
  for (size_t at = 0; at < sizeof room; at++) room[at] = byte;
  int wrong = depth > 0 ? fill_stack(byte, depth - 1) : 0;
  for (size_t at = 0; at < sizeof room; at++) wrong += room[at] != byte;
  return wrong;
}
static int visit(uintptr_t at) {
  struct meeting *meeting = (struct meeting *)at;
  volatile int on_stack = 0;
  meeting->counter_at = (uint32_t)(uintptr_t)&counter;
  meeting->stack_at = (uint32_t)(uintptr_t)&on_stack;
  say_number("the member's counter begins with", counter);
  counter = 100;
  operation = thrice;
  meeting->here = 1;
  int wrong = 0;
  while (!meeting->go) wrong += fill_stack(2, 100);
  say_whether("its stack stays as it is", wrong == 0);
  say(greeting);
  return operation(5);
}
static int own(uintptr_t unused) {
  static struct meeting meeting;
  volatile int on_stack = 0;
  counter = 8;
  int pid = start_member("visit", (uintptr_t)&meeting);
  int wrong = 0;
  while (!meeting.here) wrong += fill_stack(1, 100);
  for (int round = 0; round < 20; round++) wrong += fill_stack(1, 100);
  meeting.go = 1;
  int status = ended(pid);
  say_number("it called its own function, which answered", status);
  say_whether("the first one's stack stays as it is", wrong == 0);
  say_number("its counter", counter);
  say_number("its function answers", operation(5));
  say_whether("both have places of their own",
              meeting.counter_at != (uint32_t)(uintptr_t)&counter && meeting.stack_at != (uint32_t)(uintptr_t)&on_stack);
  return 0;
}

/* A member of a member is in the same group. */
static int hand_on(uintptr_t at) { return ended(start_member("change", at)); }
static int grandchild(uintptr_t unused) {
  say_number("the member of the member ended with", ended(start_member("hand-on", (uintptr_t)&word)));
  say_number("the first one reads", word);
  return 0;
}

/* Members that end in every way, while the others go on. */
static int trap(uintptr_t unused) { __builtin_trap(); }
static int compute(uintptr_t at) {
  *(_Atomic int32_t *)at = 1;
  for (;;) checkpoint();
}
static int sleep_long(uintptr_t at) {
  *(_Atomic int32_t *)at = 1;
  rest(PATIENCE_MS);
  return 1;
}
static int killed(const char *job, int signal) {
  static _Atomic int32_t begun;
  begun = 0;
  int pid = start_member(job, (uintptr_t)&begun);
  until_other_than(&begun, 0);
  send(pid, signal);
  return ended(pid);
}
static int ends(uintptr_t unused) {
  say_whether("a trap ends only the member", ended(start_member("trap", 0)) > 128);
  say_number("killed while it computes", killed("compute", KILL));
  say_number("terminated while it computes", killed("compute", TERMINATE));
  say_number("killed while it sleeps", killed("sleep", KILL));
  say_number("a new one ended with", ended(start_member("change", (uintptr_t)&word)));
  say_number("the first one reads", word);
  return 0;
}

const struct job jobs[] = {
    {"together", together}, {"change", change},   {"apart", apart},     {"overwrite", overwrite},
    {"own", own},           {"visit", visit},     {"ends", ends},       {"trap", trap},
    {"compute", compute},   {"sleep", sleep_long}, {"grandchild", grandchild}, {"hand-on", hand_on},
    {0},
};

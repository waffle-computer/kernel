/* `poll_oneoff`, the call of WASI below `poll` and `nanosleep`, and its calls for the clocks. Linux has nothing like it. */
#ifndef __wasm__
#include <stdio.h>
int main(void) {
  puts("no calls of WASI");
  return 1;
}
#else
#include "common.h"
#include <signal.h>
#include <wasi/api.h>

enum { MOST = 8, SPACE_BYTES = 65536 };
static __wasi_subscription_t asked[MOST];
static __wasi_event_t told[MOST];

__attribute__((import_module("wasi_snapshot_preview1"), import_name("poll_oneoff"))) int raw_poll(
    uint32_t in, uint32_t out, uint32_t count, uint32_t done);

__attribute__((import_module("wasi_snapshot_preview1"), import_name("clock_time_get"))) int raw_time(
    uint32_t clock, uint64_t precision, uint32_t out);
__attribute__((import_module("wasi_snapshot_preview1"), import_name("clock_res_get"))) int raw_precision(
    uint32_t clock, uint32_t out);

static void ask_clock(int at, uint32_t clock, uint64_t timeout, int is_absolute) {
  asked[at] = (__wasi_subscription_t){.userdata = at, .u.tag = __WASI_EVENTTYPE_CLOCK};
  asked[at].u.u.clock.id = clock;
  asked[at].u.u.clock.timeout = timeout;
  asked[at].u.u.clock.flags = is_absolute ? __WASI_SUBCLOCKFLAGS_SUBSCRIPTION_CLOCK_ABSTIME : 0;
}
static void ask_fd(int at, int fd) {
  asked[at] = (__wasi_subscription_t){.userdata = at, .u.tag = __WASI_EVENTTYPE_FD_READ};
  asked[at].u.u.fd_read.file_descriptor = fd;
}
static void run(const char *what, int count) {
  __wasi_size_t events = 0;
  int error = __wasi_poll_oneoff(asked, told, count, &events);
  printf("%s: %d", what, error);
  for (int want = 0; want < count; want++)
    for (size_t at = 0; at < events; at++)
      if (told[at].userdata == (uint64_t)want) printf(", %d is %d", want, told[at].error);
  puts("");
}
static uint32_t at(const void *place) { return (uint32_t)(uintptr_t)place; }
/* A month from now. */
static void ask_month(void) { ask_clock(0, 1, 30ull * 24 * 3600 * 1000 * MS_NS, 0); }

/* Is a question answered that has a question without an answer beside it? */
static void ready_one(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  put(ends[1], "x");
  ask_month();
  ask_fd(1, ends[0]);
  run("a month and a pipe with a byte", 2);
}
static void no_such_type(void) {
  ask_month();
  asked[0].u.tag = 9;
  run("no such type", 1);
}
/* Only the clocks 0 and 1 can wake somebody. */
static void clocks(void) {
  for (int is_absolute = 0; is_absolute < 2; is_absolute++) {
    for (int each = 0; each < 6; each++) ask_clock(each, each < 5 ? each : UINT32_MAX, 0, is_absolute);
    run(is_absolute ? "absolute times of 6 clocks" : "times of 6 clocks", 6);
  }
}
static void counts(void) {
  uint32_t done = 0;
  ask_month();
  printf("none: %d\n", raw_poll(at(asked), at(told), 0, at(&done)));
  printf("far too many: %d\n", raw_poll(at(asked), at(told), UINT32_MAX, at(&done)));
  printf("so many that they start again at 0: %d\n", raw_poll(at(asked), at(told), 1u << 28, at(&done)));
}
/* Memory that isn't there is refused before the wait. */
static void places(void) {
  uint32_t end = (uint32_t)__builtin_wasm_memory_size(0) * SPACE_BYTES, done = 7;
  int is_untouched = 1;
  ask_month();
  memset(told, 0xa5, sizeof told);
  printf("questions across the end: refused %d\n", raw_poll(end - 8, at(told), 1, at(&done)) != 0);
  printf("answers across the end: refused %d\n", raw_poll(at(asked), end - 8, 1, at(&done)) != 0);
  for (size_t each = 0; each < sizeof told; each++) is_untouched &= ((unsigned char *)told)[each] == 0xa5;
  printf("nothing was written: %d\n", is_untouched && done == 7);
}
static void place_of_count(void) {
  uint32_t end = (uint32_t)__builtin_wasm_memory_size(0) * SPACE_BYTES;
  ask_month();
  printf("the count across the end: refused %d\n", raw_poll(at(asked), at(told), 1, end - 2) != 0);
}
/* What the four clocks tell. Others tell nothing. */
static void clock_ids(void) {
  static uint64_t time, precision;
  for (uint32_t clock = 0; clock < 6; clock++) {
    time = precision = 0;
    int error = raw_time(clock, 1, at(&time)), other = raw_precision(clock, at(&precision));
    printf("clock %u: %d %d, told %d %d\n", clock, error, other, time != 0, precision != 0);
  }
}
/* They write into memory that is new, and not where there is none. */
static void clock_places(void) {
  uint32_t end = (uint32_t)__builtin_wasm_memory_size(0) * SPACE_BYTES;
  if (__builtin_wasm_memory_grow(0, 1) == SIZE_MAX) give_up("memory.grow");
  printf("into new memory: %d", raw_time(1, 1, end));
  printf(", told %d\n", *(uint64_t *)(uintptr_t)end != 0);
  end += SPACE_BYTES;
  printf("across the end: %d", raw_time(1, 1, end - 4));
  printf(", behind it: %d\n", raw_precision(1, end));
}
/* A process that sleeps uses no time of the processor. */
static void clock_kinds(void) {
  enum { SLEEP_MS = 300 };
  uint64_t before[4], after[4];
  for (uint32_t clock = 0; clock < 4; clock++) raw_time(clock, 1, at(&before[clock]));
  rest(SLEEP_MS);
  for (uint32_t clock = 0; clock < 4; clock++) raw_time(clock, 1, at(&after[clock]));
  for (uint32_t clock = 0; clock < 4; clock++)
    printf("clock %u went on meanwhile: %d\n", clock, after[clock] - before[clock] >= (SLEEP_MS - 5) * (uint64_t)MS_NS);
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"ready-one", ready_one}, {"type", no_such_type}, {"clocks", clocks},
      {"counts", counts},       {"places", places},     {"place-of-count", place_of_count},
      {"clock-ids", clock_ids}, {"clock-places", clock_places}, {"clock-kinds", clock_kinds},
  };
  begin();
  /* So that a wait which should have been an error ends. */
  alarm(5);
  return PLAY(scenes, args[1]);
}
#endif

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
/* More calls that write where the program says. The C library would pass only places of its own to most of them. */
#define RAW(module, name) __attribute__((import_module(module), import_name(name)))
RAW("wasi_snapshot_preview1", "args_sizes_get") int raw_args(uint32_t count, uint32_t size);
RAW("wasi_snapshot_preview1", "fd_read") int raw_read(int fd, uint32_t pieces, uint32_t count, uint32_t moved);
RAW("wasi_snapshot_preview1", "fd_write") int raw_write(int fd, uint32_t pieces, uint32_t count, uint32_t moved);
RAW("wasi_snapshot_preview1", "fd_seek") int raw_seek(int fd, uint64_t offset, int whence, uint32_t out);
RAW("wasi_snapshot_preview1", "fd_tell") int raw_tell(int fd, uint32_t out);
RAW("wasi_snapshot_preview1", "fd_fdstat_get") int raw_state(int fd, uint32_t out);
RAW("wasi_snapshot_preview1", "fd_prestat_get") int raw_root(int fd, uint32_t out);
RAW("wasi_snapshot_preview1", "fd_prestat_dir_name") int raw_root_name(int fd, uint32_t out, uint32_t length);
RAW("wasi_snapshot_preview1", "fd_readdir") int raw_list(int fd, uint32_t out, uint32_t size, uint64_t from, uint32_t used);
RAW("wasi_snapshot_preview1", "path_readlink") int raw_link(int fd, uint32_t path, uint32_t length, uint32_t out,
                                                            uint32_t size, uint32_t used);
RAW("wasi_snapshot_preview1", "fd_advise") int raw_advise(int fd, uint64_t from, uint64_t length, int advice);
RAW("runtime_fs", "umask") int raw_umask(int mask, uint32_t out);
RAW("runtime_proc", "pipe2") int raw_pipe(uint32_t out, int flags);
RAW("runtime_proc", "prlimit") int raw_limit(int pid, int which, uint32_t next, uint32_t old);
RAW("runtime_proc", "sigsuspend") int raw_suspend(uint32_t mask, uint32_t length);
RAW("runtime_proc", "clock_nanosleep") int raw_sleep(int clock, int flags, uint32_t time, uint32_t left);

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
/* What isn't over isn't told, beside another time and beside a clock that isn't there. */
static void two_times(void) {
  const uint64_t month = 30ull * 24 * 3600 * 1000 * MS_NS;
  ask_clock(0, 1, month, 0);
  ask_clock(1, 1, 5 * MS_NS, 0);
  run("a month and 5 ms", 2);
  ask_clock(0, 1, 5 * MS_NS, 0);
  ask_clock(1, 0, (uint64_t)time(NULL) * 1000 * MS_NS + month, 1);
  run("5 ms and the day in a month", 2);
  ask_clock(0, 1, month, 0);
  ask_clock(1, 7, 0, 0);
  run("a month and no such clock", 2);
}
/* An error in one question is told at once, with what is ready beside it. */
static void mixed(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  ask_fd(0, ends[0]);
  ask_clock(1, 9, 0, 0);
  run("an empty pipe and no such clock", 2);
  put(ends[1], "x");
  asked[1].u.tag = 200;
  run("a byte and no such type", 2);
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
static void on_alarm(int signal) { (void)signal; }
/* Calls that would write or read behind the end say so, and have done nothing. */
static void other_places(void) {
  static uint32_t piece[2];
  static uint64_t kept;
  char byte = 'x';
  const uint32_t end = (uint32_t)__builtin_wasm_memory_size(0) * SPACE_BYTES, across = end - 2;
  int ends[2], root = 3, file = sure(open("file", O_CREAT | O_RDWR, 0600), "open");
  sure(pipe(ends), "pipe");
  waits(ends[0], 0);
  piece[0] = at(&byte);
  piece[1] = 1;
  printf("sizes: %d %d\n", raw_args(across, at(&kept)), raw_args(at(&kept), across));
  printf("write: %d", raw_write(ends[1], at(piece), 1, across));
  printf(", then the pipe has %s\n", take(ends[0]));
  put(ends[1], "y");
  printf("read: %d", raw_read(ends[0], at(piece), 1, across));
  printf(", then the pipe has %s\n", take(ends[0]));
  printf("seek: %d", raw_seek(file, 5, SEEK_SET, across));
  printf(", then it is at %d, tell: %d\n", (int)lseek(file, 0, SEEK_CUR), raw_tell(file, across));
  printf("state: %d, root: %d, its name: %d\n", raw_state(file, across), raw_root(root, across), raw_root_name(root, end, 1));
  sure(symlink("a-long-enough-name", "link"), "symlink");
  printf("link: %d", raw_link(AT_FDCWD, at("link"), 4, across, 18, at(&kept)));
  printf(", its length: %d\n", raw_link(AT_FDCWD, at("link"), 4, at(told), 18, across));
  umask(022);
  printf("umask: %d", raw_umask(077, across));
  printf(", then it is %o\n", umask(022));
  const int next = sure(dup(0), "dup");
  close(next);
  printf("pipe: %d", raw_pipe(across, 0));
  printf(", then the next number is free: %d\n", dup(0) == next);
  printf("limits: %d %d\n", raw_limit(0, 7, across, 0), raw_limit(0, 7, 0, across));
  printf("mask: %d\n", raw_suspend(across, 8));
  printf("list: %d\n", raw_list(sure(open(".", O_RDONLY), "open"), at(told), sizeof told, 0, across));
  const struct timespec long_time = {.tv_sec = 60};
  signal(SIGALRM, on_alarm);
  alarm(1);
  printf("sleep: %d, what is left of it: %d\n", raw_sleep(1, 0, across, 0), raw_sleep(1, 0, at(&long_time), across));
}
static void advice(void) {
  const int file = sure(open("file", O_CREAT | O_RDWR, 0600), "open");
  printf("advice -1: %d, 0: %d", raw_advise(file, 0, 0, -1), raw_advise(file, 0, 0, 0));
  printf(", 5: %d, 6: %d\n", raw_advise(file, 0, 0, 5), raw_advise(file, 0, 0, 6));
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
      {"two-times", two_times}, {"mixed", mixed},       {"other-places", other_places},
      {"advice", advice},
  };
  begin();
  /* So that a wait which should have been an error ends. */
  alarm(5);
  return PLAY(scenes, args[1]);
}
#endif

/*
 * One thread puts two files in turn at a number, and the other uses that number. There is always one of them, so no
 * call may ever find nothing.
 */
#include "helper.h"
#include <pthread.h>
#include <poll.h>
#include <signal.h>
#include <sys/file.h>

/*
 * A race tries for `RACE_MS` to let both threads meet, so ten of them end in time also when they never do. After `TRY_MS` it
 * begins anew: two threads that have come to share a core stay there. While they do meet, it goes on until `ENOUGH`.
 */
enum { ROUNDS = 1500, CREATES = 200, ENOUGH = 1500, RACE_MS = 2500, TRY_MS = 50 };
static int two[2], number;
static atomic_int is_over, swaps, wrong;
static int first_error;
static void check(long long result) {
  if (result >= 0) return;
  if (!wrong++) first_error = errno;
}
static void swap_until_over(void) {
  for (int turn = 0; !is_over; turn++) {
    int result = dup2(two[turn % 2], number);
    check(result);
    swaps += result == number;
  }
}
/* Calls `rounds` times, and says how often a swap was made at the same time. */
static int meetings(void (*call)(int), int rounds) {
  int met = 0;
  for (int round = 0; round < rounds; round++) {
    int before = swaps;
    call(round);
    met += is_meeting(swaps - before);
  }
  return met;
}
/* The first thread calls, and the other swaps. Answers how often they met. `after` follows the calls of each turn. */
static int meets(void (*call)(int), int rounds, void (*after)(void), long long end) {
  int met = 0;
  is_over = swaps = 0;
  ask_beside(swap_until_over, end);
  long long next = clock_ms() + TRY_MS;
  do {
    met += meetings(call, rounds);
    after();
  } while (met < ENOUGH && clock_ms() < next);
  is_over = 1;
  await_done();
  return met;
}
/* Again and again until both met often. */
static void race_with(const char *name, void (*call)(int), int rounds, void (*after)(void)) {
  long long end = clock_ms() + RACE_MS;
  wrong = 0;
  int met = 0;
  do met += meets(call, rounds, after, end);
  while (met < MEETINGS && clock_ms() < end);
  say_if_untested(name, met, MEETINGS);
  printf("%s: wrong %d%s%s\n", name, wrong, wrong ? ", first " : "", wrong ? error_name(first_error) : "");
  fflush(stdout);
}

static void nothing(void) {}
static void race(const char *name, void (*call)(int)) { race_with(name, call, ROUNDS, nothing); }

static void dups(int round) {
  int fd = dup(number);
  check(fd);
  close(fd);
}
static void dups_from(int round) {
  int fd = fcntl(number, F_DUPFD_CLOEXEC, 60);
  check(fd);
  close(fd);
}
/*
 * The C library of Wasm programs lets one thread at a time into `dup2`, because it keeps a list of folders beside the kernel.
 * Two of them would never meet in the kernel, so this one asks it directly.
 */
#ifdef __wasi__
__attribute__((import_module("runtime_proc"), import_name("fd_dup"))) int dup_in_kernel(int fd, int target, int flags);
static int dup_onto(int fd, int target) {
  enum { ONTO = 2 };
  int result = dup_in_kernel(fd, target, ONTO);
  if (result >= 0) return result;
  errno = -result;
  return -1;
}
#else
static int dup_onto(int fd, int target) { return dup2(fd, target); }
#endif
static void dups_to(int round) { check(dup_onto(number, 70)); }
static void sets_cloexec(int round) { check(fcntl(number, F_SETFD, round % 2 ? FD_CLOEXEC : 0)); }
static void gets_cloexec(int round) { check(fcntl(number, F_GETFD)); }
static void sets_flags(int round) { check(fcntl(number, F_SETFL, round % 2 ? O_APPEND : 0)); }
static void gets_flags(int round) { check(fcntl(number, F_GETFL)); }
static void looks(int round) {
  struct stat about;
  check(fstat(number, &about));
}
static void seeks(int round) { check(lseek(number, 0, SEEK_SET)); }
static void reads(int round) {
  char byte;
  check(pread(number, &byte, 1, 0));
}
static int written;
static void writes(int round) {
  check(write(number, "x", 1));
  written++;
}
static void polls(int round) {
  struct pollfd wait = {number, POLLIN, 0};
  errno = EBADF;
  check(poll(&wait, 1, 0) == 1 && !(wait.revents & POLLNVAL) ? 0 : -1);
}
static void begin_swaps(void) {
  begin_helper();
  number = need(dup(two[0]), "dup");
}
static void begin_with_files(void) {
  make("a", "aaaa");
  make("b", "bbbb");
  two[0] = need(open("a", O_RDWR), "a");
  two[1] = need(open("b", O_RDWR), "b");
  /* While somebody has a lock, a kernel can't let go of a file on its shortest way. */
  need(flock(open("c", O_RDWR | O_CREAT, 0644), LOCK_EX), "flock");
  begin_swaps();
}
static void close_on_exec(void) {
  begin_with_files();
  race("F_SETFD", sets_cloexec);
  race("F_GETFD", gets_cloexec);
  end_helper();
}
/* The number has a file all the time, so its name leads somewhere all the time. */
static const char *name_of_number(void) {
  static char name[32];
  snprintf(name, sizeof name, "/dev/fd/%d", number);
  return name;
}
static void opens_name(int round) {
  int fd = open(name_of_number(), O_RDONLY);
  check(fd);
  close(fd);
}
static void looks_at_name(int round) {
  struct stat about;
  check(stat(name_of_number(), &about));
}
static void reads_link(int round) {
  char text[64];
  check(readlink(name_of_number(), text, sizeof text));
}
static void names(void) {
  begin_with_files();
  race("open", opens_name);
  race("stat", looks_at_name);
  race("readlink", reads_link);
  end_helper();
}
static void files(void) {
  begin_with_files();
  int before = count_open();
  race("dup", dups);
  race("F_DUPFD_CLOEXEC", dups_from);
  race("dup2", dups_to);
  close(70);
  race("F_SETFL", sets_flags);
  race("F_GETFL", gets_flags);
  race("fstat", looks);
  race("lseek", seeks);
  race("pread", reads);
  race("poll", polls);
  fcntl(two[0], F_SETFL, O_APPEND);
  fcntl(two[1], F_SETFL, O_APPEND);
  struct stat old[2], new[2];
  for (int each = 0; each < 2; each++) fstat(two[each], &old[each]);
  race("write", writes);
  for (int each = 0; each < 2; each++) fstat(two[each], &new[each]);
  long long more = (new[0].st_size - old[0].st_size) + (new[1].st_size - old[1].st_size);
  printf("each byte is there once: %d\n", more == written);
  printf("no descriptor is left over: %d\n", count_open() == before);
  end_helper();
}

static void opens_in(int round) {
  int fd = openat(number, "file", O_RDONLY);
  check(fd);
  close(fd);
}
static const char *name_for(int round) {
  static char name[16];
  snprintf(name, sizeof name, "n%d", round);
  return name;
}
static void creates(int round) {
  int fd = openat(number, name_for(round), O_WRONLY | O_CREAT | O_EXCL, 0644);
  check(fd);
  close(fd);
}
static void makes_folders(int round) { check(mkdirat(number, name_for(round), 0755)); }
/* Each name of a turn is in one of both folders, and only in one. This removes them, so no turn leaves anything. */
static int are_once;
static void take_away(int unlink_flags) {
  for (int round = 0; round < CREATES; round++) {
    int in_a = unlinkat(two[0], name_for(round), unlink_flags) == 0;
    int in_b = unlinkat(two[1], name_for(round), unlink_flags) == 0;
    are_once &= in_a + in_b == 1;
  }
}
static void take_files_away(void) { take_away(0); }
static void take_folders_away(void) { take_away(AT_REMOVEDIR); }
static void folders(void) {
  need(mkdir("a", 0755), "a");
  need(mkdir("b", 0755), "b");
  make("a/file", "a");
  make("b/file", "b");
  two[0] = need(open("a", O_RDONLY | O_DIRECTORY), "a");
  two[1] = need(open("b", O_RDONLY | O_DIRECTORY), "b");
  begin_swaps();
  int before = count_open();
  race("openat", opens_in);
  are_once = 1;
  race_with("openat with O_EXCL", creates, CREATES, take_files_away);
  printf("each file is there once: %d\n", are_once);
  are_once = 1;
  race_with("mkdirat", makes_folders, CREATES, take_folders_away);
  printf("each folder is there once: %d\n", are_once);
  printf("no descriptor is left over: %d\n", count_open() == before);
  end_helper();
}

/*
 * Many small writes of two threads through one description. Each of them moves the position for the other. They met where one
 * wrote only a few times before the other did.
 */
enum { WRITES = 20000 };
static void write_many(const char *two) {
  for (int round = 0; round < WRITES; round++) write(number, two, 2);
}
static atomic_int is_writing;
static void writes_there(void) {
  is_writing = 1;
  write_many("bb");
}
static void writers(void) {
  static char text[WRITES * 4 + 1];
  number = need(open("f", O_RDWR | O_CREAT, 0644), "f");
  begin_helper();
  int met = 0, lost = 0, torn = 0;
  long long end = clock_ms() + MEETING_MS;
  do {
    need(ftruncate(number, 0), "ftruncate");
    lseek(number, 0, SEEK_SET);
    is_writing = 0;
    ask_beside(writes_there, end);
    while (!is_writing) continue;
    write_many("aa");
    await_done();
    int count = pread(number, text, sizeof text, 0);
    lost += WRITES * 4 - count;
    for (int each = 0, last = 0; each + 1 < count; each += 2) {
      torn += text[each] != text[each + 1];
      if (text[each] == text[last]) continue;
      met += is_meeting((each - last) / 2);
      last = each;
    }
  } while (met < MEETINGS && clock_ms() < end);
  say_if_untested("writes of two threads", met, MEETINGS);
  printf("lost bytes %d, torn %d\n", lost, torn);
  end_helper();
}

/* Two threads open files and pipes at once. Each has to find its own bytes in its own descriptors. */
enum { HOLDS = 30, LEAST_TURNS = 10 };
static atomic_int opened_there;
/* `met` counts the opens during which the other thread opened something too. */
static int opens_many(char mine, int *met) {
  char name[] = {mine, 0};
  int files[HOLDS], pipes[HOLDS][2], mistakes = 0;
  for (int each = 0; each < HOLDS; each++) {
    int before = opened_there;
    files[each] = open(name, O_RDONLY);
    mistakes += files[each] < 0 || pipe(pipes[each]) != 0;
    if (mine == 'b') opened_there++;
    *met += is_meeting(opened_there - before);
  }
  for (int each = 0; each < HOLDS && !mistakes; each++) {
    tell(pipes[each][1], mine);
    mistakes += hear(files[each]) != mine;
    mistakes += hear(pipes[each][0]) != mine;
  }
  for (int each = 0; each < HOLDS && !mistakes; each++) {
    close(files[each]);
    close(pipes[each][0]);
    close(pipes[each][1]);
  }
  return mistakes;
}
static int mistakes_there;
static void opens_there(void) {
  int met = 0;
  while (!is_over && !mistakes_there) mistakes_there = opens_many('b', &met);
}
static int mistakes_here;
static int opens_beside(long long end) {
  int met = 0;
  is_over = 0;
  ask_beside(opens_there, end);
  long long next = clock_ms() + TRY_MS;
  for (int turn = 0; !mistakes_here && (turn < LEAST_TURNS || (met < MEETINGS && clock_ms() < next)); turn++)
    mistakes_here = opens_many('a', &met);
  is_over = 1;
  await_done();
  return met;
}
static void own_numbers(void) {
  make("a", "a");
  make("b", "b");
  begin_helper();
  int before = count_open(), met = 0;
  long long end = clock_ms() + MEETING_MS;
  do met += opens_beside(end);
  while (met < MEETINGS && !mistakes_here && !mistakes_there && clock_ms() < end);
  say_if_untested("opens of two threads", met, MEETINGS);
  printf("mistakes: %d and %d\n", mistakes_here, mistakes_there);
  printf("no descriptor is left over: %d\n", count_open() == before);
  end_helper();
}

static const struct scene SCENES[] = {{"files", files}, {"names", names}, {"close-on-exec", close_on_exec}, {"folders", folders}, {"own-numbers", own_numbers}, {"writers", writers}};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }

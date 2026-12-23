/*
 * One thread puts two files in turn at a number, and the other uses that number. There is always one of them, so no
 * call may ever find nothing.
 */
#include "helper.h"
#include <pthread.h>
#include <poll.h>
#include <signal.h>
#include <sys/file.h>

enum { ROUNDS = 1500, CREATES = 200, MOST_TURNS = 700 };
static int two[2], number;
static atomic_int is_over, swaps, wrong;
static int first_error;
static void check(long long result) {
  if (result >= 0) return;
  if (!wrong++) first_error = errno;
}
static void swap_until_over(void) {
  while (!is_over) {
    dup2(two[swaps % 2], number);
    swaps++;
  }
}
/* Calls `rounds` times, and says how often there was a swap meanwhile. */
static int meetings(void (*call)(int), int first, int rounds) {
  int met = 0;
  for (int round = first; round < first + rounds; round++) {
    int before = swaps;
    call(round);
    met += swaps != before;
  }
  return met;
}
/*
 * The first thread calls, and the other swaps. Threads that only take turns never meet inside a call. So this goes on
 * until there were swaps during one call in twenty, and says so when that never happens.
 */
static void race(const char *name, void (*call)(int), int rounds) {
  is_over = swaps = wrong = 0;
  ask(swap_until_over);
  while (swaps < 2) usleep(100);
  int is_at_once = 0;
  for (int turn = 0; turn < MOST_TURNS && !is_at_once; turn++) is_at_once = meetings(call, turn * rounds, rounds) >= rounds / 20;
  is_over = 1;
  await_done();
  printf("%s: at once %d, wrong %d%s%s\n", name, is_at_once, wrong, wrong ? ", first " : "", wrong ? error_name(first_error) : "");
  fflush(stdout);
}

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
static void dups_to(int round) { check(dup2(number, 70)); }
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
  race("F_SETFD", sets_cloexec, ROUNDS);
  race("F_GETFD", gets_cloexec, ROUNDS);
  end_helper();
}
static void files(void) {
  begin_with_files();
  int before = count_open();
  race("dup", dups, ROUNDS);
  race("F_DUPFD_CLOEXEC", dups_from, ROUNDS);
  race("dup2", dups_to, ROUNDS);
  close(70);
  race("F_SETFL", sets_flags, ROUNDS);
  race("F_GETFL", gets_flags, ROUNDS);
  race("fstat", looks, ROUNDS);
  race("lseek", seeks, ROUNDS);
  race("pread", reads, ROUNDS);
  race("poll", polls, ROUNDS);
  fcntl(two[0], F_SETFL, O_APPEND);
  fcntl(two[1], F_SETFL, O_APPEND);
  struct stat old[2], new[2];
  for (int each = 0; each < 2; each++) fstat(two[each], &old[each]);
  race("write", writes, ROUNDS);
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
/* Each name is in one of both folders, and in no more than one. */
static int once_in_two(int unlink_flags) {
  int count = 0;
  for (int round = 0;; round++) {
    int in_a = unlinkat(two[0], name_for(round), unlink_flags) == 0;
    int in_b = unlinkat(two[1], name_for(round), unlink_flags) == 0;
    if (in_a + in_b == 2) return -1;
    if (in_a + in_b == 0) break;
    count++;
  }
  return count;
}
static void folders(void) {
  need(mkdir("a", 0755), "a");
  need(mkdir("b", 0755), "b");
  make("a/file", "a");
  make("b/file", "b");
  two[0] = need(open("a", O_RDONLY | O_DIRECTORY), "a");
  two[1] = need(open("b", O_RDONLY | O_DIRECTORY), "b");
  begin_swaps();
  int before = count_open();
  race("openat", opens_in, ROUNDS);
  race("openat with O_EXCL", creates, CREATES);
  printf("each file is there once: %d\n", once_in_two(0) >= CREATES);
  race("mkdirat", makes_folders, CREATES);
  printf("each folder is there once: %d\n", once_in_two(AT_REMOVEDIR) >= CREATES);
  printf("no descriptor is left over: %d\n", count_open() == before);
  end_helper();
}

/* Two threads open files and pipes at once. Each has to find its own bytes in its own descriptors. */
enum { HOLDS = 30 };
static int opens_many(char mine) {
  char name[] = {mine, 0};
  int files[HOLDS], pipes[HOLDS][2], mistakes = 0;
  for (int each = 0; each < HOLDS; each++) {
    files[each] = open(name, O_RDONLY);
    mistakes += files[each] < 0 || pipe(pipes[each]) != 0;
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
  for (int round = 0; round < 10; round++) mistakes_there += opens_many('b');
}
static void own_numbers(void) {
  make("a", "a");
  make("b", "b");
  begin_helper();
  int before = count_open(), mistakes = 0;
  ask(opens_there);
  for (int round = 0; round < 10; round++) mistakes += opens_many('a');
  await_done();
  printf("mistakes: %d and %d\n", mistakes, mistakes_there);
  printf("no descriptor is left over: %d\n", count_open() == before);
  end_helper();
}

static const struct scene SCENES[] = {{"files", files}, {"close-on-exec", close_on_exec}, {"folders", folders}, {"own-numbers", own_numbers}};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }

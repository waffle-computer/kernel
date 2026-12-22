/* The five calls from a real program: whether the answers are right, what one call costs, and a stack that runs out. */
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static double now_ns(void) {
  struct timespec time;
  clock_gettime(CLOCK_MONOTONIC, &time);
  return time.tv_sec * 1e9 + time.tv_nsec;
}

/* The mask is what was set last, and a new process starts with an empty one. */
static int mask(long count) {
  sigset_t none, one, seen;
  sigemptyset(&none);
  sigemptyset(&one);
  sigaddset(&one, SIGUSR1);
  long wrong = 0;
  for (long i = 0; i < count; i++) {
    memset(&seen, 0xff, sizeof seen);
    wrong += sigprocmask(SIG_BLOCK, NULL, &seen) != 0 || memcmp(&seen, &none, sizeof seen) != 0;
  }
  sigprocmask(SIG_BLOCK, &one, NULL);
  for (long i = 0; i < count; i++) {
    memset(&seen, 0xff, sizeof seen);
    wrong += sigprocmask(SIG_BLOCK, NULL, &seen) != 0 || memcmp(&seen, &one, sizeof seen) != 0;
  }
  printf("%ld wrong\n", wrong);
  return 0;
}

/* What the calls cost, each in a loop of its own. `wrong` counts answers that are not as expected. */
static int from, to, wrong;
static const char *path;
static struct stat found;
static void read_mask(void) { sigset_t seen; wrong += sigprocmask(SIG_BLOCK, NULL, &seen) != 0; }
static void change_mask(void) {
  static int turn;
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  wrong += sigprocmask(turn++ & 1 ? SIG_UNBLOCK : SIG_BLOCK, &set, NULL) != 0;
}
static void stat_path(void) { wrong += stat(path, &found) != 0; }
static void stat_missing(void) { wrong += stat("/usr/local/bin/clear", &found) == 0; }
static void open_close(void) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  wrong += fd < 0 || close(fd) != 0;
}
static void dup_close(void) {
  int fd = dup(from);
  wrong += fd < 0 || close(fd) != 0;
}
static void dup_onto(void) { wrong += dup2(from, to) != to; }
static void make_remove(void) {
  int fd = open("/work/made", O_WRONLY | O_CREAT | O_EXCL, 0644);
  wrong += fd < 0 || close(fd) != 0;
  wrong += unlink("/work/made") != 0;
}
static const struct { const char *name; void (*call)(void); } calls[] = {
    {"mask", read_mask}, {"mask-set", change_mask}, {"stat", stat_path}, {"stat-missing", stat_missing},
    {"open-close", open_close}, {"dup-close", dup_close}, {"dup2", dup_onto}, {"make-remove", make_remove},
};
static int cost(long count, int rounds, const char *only) {
  path = "/usr/share/terminfo/x/xterm-256color";
  if (stat(path, &found) != 0) path = "/usr/bin/clear";
  from = open("/dev/null", O_RDONLY);
  to = dup(from);
  for (size_t which = 0; which < sizeof calls / sizeof *calls; which++) {
    if (only && strcmp(only, calls[which].name)) continue;
    printf("%s", calls[which].name);
    for (int round = 0; round < rounds; round++) {
      double started = now_ns();
      for (long i = 0; i < count; i++) calls[which].call();
      printf(" %.2f", (now_ns() - started) / count);
    }
    puts("");
  }
  printf("%d wrong\n", wrong);
  return wrong != 0;
}

/* Call until the stack of the engine is full, somewhere in this program, beside it or in the kernel. `skew` moves the place. */
static int __attribute__((noinline)) deep(int left, volatile char *above) {
  volatile char here = *above + 1;
  int fd = open("/work/deep", O_RDWR | O_CREAT, 0644);
  if (fd >= 0) close(fd);
  stat("/work/deep", &found);
  return deep(left + 1, &here) + here;
}
static int __attribute__((noinline)) skewed(int skew, volatile char *above) {
  volatile char here = *above;
  return skew > 0 ? skewed(skew - 1, &here) + here : deep(0, &here);
}

/* Files that replace each other under one name, and one that comes and goes. Size and mode of each belong together. */
static mode_t mode_of(long size) { return 0600 | (size & 077); }
static void put(const char *name, long size) {
  static const char bytes[128];
  int fd = open(name, O_WRONLY | O_CREAT | O_EXCL, mode_of(size));
  wrong += fd < 0 || write(fd, bytes, size) != size || close(fd) != 0;
}
static int change_names(long count) {
  umask(0);
  for (long i = 0; i < count; i++) {
    put("/work/race/next", 1 + i % 120);
    wrong += rename("/work/race/next", "/work/race/it") != 0;
    put("/work/race/blink", 1 + i % 120);
    wrong += unlink("/work/race/blink") != 0;
  }
  printf("%d wrong\n", wrong);
  return wrong != 0;
}
static int belongs(void) { return found.st_nlink <= 1 && (found.st_mode & 07777) == mode_of(found.st_size); }
static int watch_names(long count) {
  long torn = 0, missing = 0, seen = 0, failed = 0;
  ino_t last = 0;
  for (long i = 0; i < count; i++) {
    if (stat("/work/race/it", &found) != 0) missing++;
    else torn += !belongs(), seen += found.st_ino != last, last = found.st_ino;
    /* It is made first and filled then, so an empty one may have any mode. */
    if (stat("/work/race/blink", &found) == 0) torn += found.st_size != 0 && !belongs();
    int fd = open("/work/race/it", O_RDONLY);
    failed += fd < 0 || fstat(fd, &found) != 0 || !belongs() || close(fd) != 0;
  }
  printf("%ld torn, %ld missing, %ld failed, %s\n", torn, missing, failed, seen > 1 ? "changes seen" : "no change seen");
  return torn + missing + failed != 0;
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "";
  long count = argc > 2 ? atol(argv[2]) : 0;
  volatile char none = 0;
  if (!strcmp(what, "mask")) return mask(count);
  if (!strcmp(what, "cost")) return cost(count, argc > 3 ? atoi(argv[3]) : 5, argc > 4 ? argv[4] : NULL);
  if (!strcmp(what, "change-names")) return change_names(count);
  if (!strcmp(what, "watch-names")) return watch_names(count);
  if (!strcmp(what, "deep")) return skewed(count, &none);
  return 64;
}

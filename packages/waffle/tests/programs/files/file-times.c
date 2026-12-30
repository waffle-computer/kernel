/* The three times of a file: who sets them, and who leaves them alone. */
#define _GNU_SOURCE 1
#include "files.h"
#include <time.h>

/* Years ago, so it is easily told from now. */
#define THEN(more) {1000000000 + (more), 123456780 + (more)}
#define NOW {0, UTIME_NOW}
#define SAME {0, UTIME_OMIT}
enum { MINUTE = 60 };

static void print_time(const char *name, struct timespec at) {
  long long ago = (long long)time(NULL) - at.tv_sec;
  if (ago > -MINUTE && ago < MINUTE) printf(" %s now", name);
  else printf(" %s %lld.%09ld", name, (long long)at.tv_sec, at.tv_nsec);
}
static void print_times(const char *path, struct stat found) {
  printf("%s:", path);
  print_time("atime", found.st_atim);
  print_time("mtime", found.st_mtim);
  print_time("ctime", found.st_ctim);
  putchar('\n');
}
static void times(const char *path) { print_times(path, stat_of(path)); }
static void link_times(const char *path) { print_times(path, link_of(path)); }
/* Whether following a link sets its access time depends on how the disk is mounted, so this leaves that out. */
static void followed_link(const char *path) {
  struct stat found = link_of(path);
  printf("%s:", path);
  print_time("mtime", found.st_mtim);
  print_time("ctime", found.st_ctim);
  putchar('\n');
}

static int set(const char *path, struct timespec atime, struct timespec mtime) {
  struct timespec both[2] = {atime, mtime};
  return utimensat(AT_FDCWD, path, both, 0);
}
#define SET(path, a, m) said("set " path " " #a " " #m, set(path, (struct timespec)a, (struct timespec)m), 0)
static int is_later(struct timespec one, struct timespec other) {
  return one.tv_sec > other.tv_sec || (one.tv_sec == other.tv_sec && one.tv_nsec > other.tv_nsec);
}
/* Longer than a tick of the clock that files are given. */
static void tick(void) { usleep(20000); }

static void setting(void) {
  put("file", "x");
  struct stat before = stat_of("file");
  tick();
  SET("file", THEN(1), THEN(2));
  times("file");
  printf("ctime moved: %d\n", is_later(stat_of("file").st_ctim, before.st_ctim));
  SET("file", THEN(3), SAME);
  times("file");
  SET("file", SAME, THEN(4));
  times("file");
  int fd = open("file", O_RDONLY);
  TRY(futimens(fd, ((struct timespec[2]){THEN(5), SAME})));
  times("file");
  TRY(futimens(fd, ((struct timespec[2]){SAME, THEN(6)})));
  times("file");
  MUST(mkdir("dir", 0755) == 0);
  SET("dir", THEN(7), THEN(8));
  times("dir");
}
static void to_now(void) {
  put("file", "x");
  SET("file", THEN(1), THEN(2));
  SET("file", SAME, NOW);
  times("file");
  SET("file", THEN(1), THEN(2));
  SET("file", NOW, SAME);
  times("file");
  SET("file", THEN(1), THEN(2));
  TRY(utimensat(AT_FDCWD, "file", NULL, 0));
  times("file");
}
static void wrong(void) {
  put("file", "x");
  SET("file", THEN(1), THEN(2));
  struct stat before = stat_of("file");
  tick();
  struct timespec atime = {1, 1000000000};
  printf("atime with 10^9 ns: %s\n", set("file", atime, before.st_mtim) < 0 ? error_name(errno) : "ok");
  SET("file", SAME, SAME);
  times("file");
  struct stat after = stat_of("file");
  printf("ctime moved: %d\n", is_later(after.st_ctim, before.st_ctim));
  SET("missing", THEN(1), THEN(2));
  SET("missing/file", THEN(1), THEN(2));
}
/* Not -1 or -2: they are `UTIME_NOW` and `UTIME_OMIT` in the C library for WebAssembly. */
static void below_zero(void) {
  put("file", "x");
  SET("file", THEN(1), THEN(2));
  struct stat before = stat_of("file");
  struct timespec minus = {1, -3};
  printf("mtime with -3 ns: %s\n", set("file", before.st_atim, minus) < 0 ? error_name(errno) : "ok");
  times("file");
}
/* Whether the status changed since `last`, after a pause that is longer than a clock tick of the disk. */
static struct timespec later(const char *path, struct timespec last) {
  struct timespec now = stat_of(path).st_ctim;
  int is_later = now.tv_sec > last.tv_sec || (now.tv_sec == last.tv_sec && now.tv_nsec > last.tv_nsec);
  printf("ctime is later: %d\n", is_later);
  usleep(20000);
  return now;
}
static void changes(void) {
  put("file", "x");
  MUST(mkdir("dir", 0755) == 0);
  SET("file", THEN(1), THEN(2));
  int fd = open("file", O_WRONLY);
  COUNT(write(fd, "y", 1));
  times("file");
  struct stat found = stat_of("file");
  printf("mtime is ctime: %d\n", memcmp(&found.st_mtim, &found.st_ctim, sizeof found.st_mtim) == 0);
  SET("file", THEN(1), THEN(2));
  TRY(ftruncate(fd, 0));
  times("file");
  SET("file", THEN(1), THEN(2));
  TRY(truncate("file", 3));
  times("file");
  found = stat_of("file");
  printf("mtime is ctime: %d\n", memcmp(&found.st_mtim, &found.st_ctim, sizeof found.st_mtim) == 0);
  SET("file", THEN(1), THEN(2));
  SET("dir", THEN(3), THEN(4));
  struct timespec last = stat_of("file").st_ctim;
  usleep(20000);
  TRY(chmod("file", 0600));
  times("file");
  last = later("dir/../file", last);
  TRY(link("file", "dir/other"));
  last = later("file", last);
  TRY(rename("file", "dir/file"));
  times("dir/file");
  later("dir/other", last);
  times("dir");
  SET("dir", THEN(3), THEN(4));
  TRY(unlink("dir/file"));
  times("dir/other");
  times("dir");
}
/* Whatever a new name is for, its folder has changed. */
static void new_names(void) {
  put("file", "x");
  MUST(mkdir("dir", 0755) == 0);
  SET("dir", THEN(1), THEN(2));
  OPEN("dir/file", O_WRONLY | O_CREAT);
  times("dir");
  SET("dir", THEN(1), THEN(2));
  TRY(mkdir("dir/folder", 0755));
  times("dir");
  SET("dir", THEN(1), THEN(2));
  TRY(symlink("file", "dir/link"));
  times("dir");
  SET("dir", THEN(1), THEN(2));
  TRY(link("file", "dir/second"));
  times("dir");
  SET("dir", THEN(1), THEN(2));
  TRY(mkfifo("dir/fifo", 0600));
  times("dir");
  SET("dir", THEN(1), THEN(2));
  OPEN("dir/file", O_WRONLY | O_CREAT);
  times("dir");
}
static void moved_out(void) {
  MUST(mkdir("from", 0755) == 0 && mkdir("from/folder", 0755) == 0 && mkdir("to", 0755) == 0);
  put("from/file", "x");
  SET("from", THEN(1), THEN(2));
  TRY(rename("from/file", "to/file"));
  times("from");
  SET("from", THEN(1), THEN(2));
  TRY(rename("from/folder", "to/folder"));
  times("from");
}
static void read_only(void) {
  put("file", "x");
  TRY(chmod("file", 0400));
  SET("file", THEN(1), THEN(2));
  times("file");
  TRY(chmod("file", 0));
  SET("file", THEN(3), THEN(4));
  times("file");
}
static void of_links(void) {
  struct timespec link_time[2] = {THEN(5), THEN(6)};
  put("target", "x");
  SET("target", THEN(1), THEN(2));
  MUST(symlink("target", "link") == 0);
  TRY(utimensat(AT_FDCWD, "link", link_time, AT_SYMLINK_NOFOLLOW));
  link_times("link");
  times("target");
  SET("link", THEN(3), THEN(4));
  followed_link("link");
  times("link");
  TRY(rename("link", "moved"));
  followed_link("moved");
  times("target");
  TRY(unlink("moved"));
  times("target");
}
static void slashes(void) {
  put("file", "x");
  MUST(mkdir("dir", 0755) == 0 && symlink("dir", "link") == 0);
  SET("file/", THEN(1), THEN(2));
  TRY(chmod("file/", 0644));
  SET("dir/", THEN(1), THEN(2));
  TRY(chmod("dir/", 0700));
  times("dir");
  SET("link/", THEN(3), THEN(4));
  TRY(chmod("link/", 0750));
  times("dir");
  printf("dir %04o, file %04o\n", mode_of("dir"), mode_of("file"));
}

SCENES({"setting", setting}, {"to-now", to_now}, {"wrong", wrong}, {"below-zero", below_zero}, {"changes", changes}, {"new-names", new_names},
       {"moved-out", moved_out}, {"read-only", read_only}, {"of-links", of_links}, {"slashes", slashes})

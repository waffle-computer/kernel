/* What the system says to arguments that the C library may refuse before it asks. */
#include "common.h"
#include <stdint.h>
#include <sys/resource.h>
#include <sys/uio.h>

enum { CORE = 4, NO_RESOURCE = 99, OTHER_CLOCK = 99, MONOTONIC = 1, THREAD_CPU = 3, ABSOLUTE = 1, OTHER_FLAG = 2 };
#ifdef __wasi__
#define IMPORT(module, name) __attribute__((__import_module__(module), __import_name__(name)))
IMPORT("runtime_proc", "clock_nanosleep")
int32_t raw_sleep(int32_t, int32_t, const struct timespec *, struct timespec *);
IMPORT("runtime_proc", "prlimit") int32_t raw_limit(int32_t, int32_t, const struct rlimit *, struct rlimit *);
IMPORT("wasi_snapshot_preview1", "fd_filestat_set_times") int32_t raw_times(int32_t, int64_t, int64_t, int32_t);
IMPORT("wasi_snapshot_preview1", "path_filestat_set_times")
int32_t raw_path_times(int32_t, int32_t, const char *, size_t, int64_t, int64_t, int32_t);
IMPORT("wasi_snapshot_preview1", "fd_read") int32_t raw_read(int32_t, const struct iovec *, int32_t, uint32_t *);
IMPORT("wasi_snapshot_preview1", "fd_write") int32_t raw_write(int32_t, const struct iovec *, int32_t, uint32_t *);
/* Only one form of answer: 0, or -1 and `errno`. */
static long system_says(int32_t result) {
  errno = result < 0 ? -result : result;
  return result == 0 ? 0 : -1;
}
static long sleeps(int clock, int flags, const struct timespec *time) {
  return system_says(raw_sleep(clock, flags, time, NULL));
}
static long limits(pid_t pid, int resource, struct rlimit *old) {
  return system_says(raw_limit(pid, resource, NULL, old));
}
static ssize_t reads(int fd, const struct iovec *pieces, int count) {
  uint32_t size = 99;
  return system_says(raw_read(fd, pieces, count, &size)) < 0 ? -1 : (ssize_t)size;
}
static ssize_t writes(int fd, const struct iovec *pieces, int count) {
  uint32_t size = 99;
  return system_says(raw_write(fd, pieces, count, &size)) < 0 ? -1 : (ssize_t)size;
}
#else
#include <sys/syscall.h>
static long sleeps(int clock, int flags, const struct timespec *time) {
  return syscall(SYS_clock_nanosleep, clock, flags, time, NULL);
}
static long limits(pid_t pid, int resource, struct rlimit *old) {
  return syscall(SYS_prlimit64, pid, resource, NULL, old);
}
static ssize_t reads(int fd, const struct iovec *pieces, int count) { return syscall(SYS_readv, fd, pieces, count); }
static ssize_t writes(int fd, const struct iovec *pieces, int count) { return syscall(SYS_writev, fd, pieces, count); }
#endif

/* Each once without any piece, and once with two empty ones. The library answers some of these itself. */
static void move_none(const char *what, int fd) {
  char byte = 0;
  struct iovec two[2] = {{&byte, 0}, {&byte, 0}};
  printf("%s: read %s", what, moved(reads(fd, two, 0)));
  printf(" %s", moved(reads(fd, two, 2)));
  printf(", write %s", moved(writes(fd, two, 0)));
  printf(" %s\n", moved(writes(fd, two, 2)));
}
static void fill(int fd) {
  static const char page[4096];
  must(fcntl(fd, F_SETFL, O_NONBLOCK), "fcntl");
  while (write(fd, page, sizeof page) > 0) {
  }
  must(fcntl(fd, F_SETFL, 0), "fcntl");
}
static void pieces(void) {
  int ends[2];
  must(pipe(ends), "pipe");
  move_none("closed", 99);
  move_none("negative", -2);
  move_none("an empty pipe", ends[0]);
  fill(ends[1]);
  move_none("the other end of a full one", ends[1]);
  move_none("a folder", (int)must(open(".", O_RDONLY | O_DIRECTORY), "a folder"));
  move_none("only its path", (int)must(open(".", O_PATH), "a path"));
  move_none("only for writing", (int)must(open("file", O_CREAT | O_WRONLY, 0644), "a file"));
  move_none("only for reading", (int)must(open("file", O_RDONLY), "a file"));
  move_none("a full device", (int)must(open("/dev/full", O_WRONLY), "/dev/full"));
}

static void nap(const char *what, int clock, int flags, long long seconds, long ns) {
  struct timespec time = {seconds, ns};
  printf("%s: %s\n", what, answer(sleeps(clock, flags, &time)));
}
static void naps(void) {
  nap("no time", MONOTONIC, 0, 0, 0);
  nap("the most nanoseconds that a time has, long ago", MONOTONIC, ABSOLUTE, 0, 999999999);
  nap("a nanosecond more", MONOTONIC, 0, 0, 1000000000);
  nap("nanoseconds below 0", MONOTONIC, 0, 0, -1);
  nap("seconds below 0", MONOTONIC, 0, -1, 0);
  nap("until seconds below 0", MONOTONIC, ABSOLUTE, -1, 0);
  nap("a clock that nobody knows", OTHER_CLOCK, 0, 0, 0);
  nap("the clock of a thread", THREAD_CPU, 0, 0, 0);
}
static void others(void) {
  struct rlimit found;
  pid_t child = checked(fork());
  if (child == 0) _exit(0);
  must(waitpid(child, NULL, 0), "waitpid");
  printf("itself: %s\n", answer(limits(0, CORE, &found)));
  printf("itself by its number: %s\n", answer(limits(getpid(), CORE, &found)));
  printf("a number below 0: %s\n", answer(limits(-5, CORE, &found)));
  printf("a process that has gone: %s\n", answer(limits(child, CORE, &found)));
  printf("that and an unknown limit: %s\n", answer(limits(child, NO_RESOURCE, &found)));
  printf("an unknown limit: %s\n", answer(limits(0, NO_RESOURCE, &found)));
}
static void parent(void) {
  struct rlimit found;
  printf("a parent: %s\n", answer(limits(getppid(), CORE, &found)));
}

#ifdef __wasi__
enum { ATIME = 1, ATIME_NOW = 2, MTIME = 4, MTIME_NOW = 8, UNKNOWN = 16, ROOT = 3, SECOND = 1000000000 };
static void set(const char *what, int file, int flags) {
  static const char path[] = "work/file";
  struct stat is;
  printf("%s: %s", what, answer(system_says(raw_times(file, 7LL * SECOND, 8LL * SECOND, flags))));
  printf(", by its path %s", answer(system_says(raw_path_times(ROOT, 1, path, sizeof path - 1, 7LL * SECOND, 8LL * SECOND, flags))));
  must(fstat(file, &is), "fstat");
  printf(", read at %s, changed at %s\n", is.st_atim.tv_sec == 7 ? "7" : "another time", is.st_mtim.tv_sec == 8 ? "8" : "another time");
}
static void times(void) {
  int file = (int)must(open("file", O_CREAT | O_RDWR, 0644), "file");
  set("given and present read time", file, ATIME | ATIME_NOW);
  set("given and present change time", file, MTIME | MTIME_NOW);
  set("an unknown flag", file, ATIME | MTIME | UNKNOWN);
  set("neither time", file, 0);
  set("one given, one present", file, ATIME | MTIME_NOW);
  set("both given", file, ATIME | MTIME);
}
static void differs(void) {
  nap("an unknown flag", MONOTONIC, OTHER_FLAG, 0, 0);
  struct rlimit found;
  printf("the limits of the first process: %s\n", answer(limits(1, CORE, &found)));
}
#else
static void times(void) {}
static void differs(void) {}
#endif

int main(int count, char **args) {
  begin();
  static const struct {
    const char *name;
    void (*run)(void);
  } scenes[] = {{"pieces", pieces}, {"naps", naps}, {"others", others}, {"parent", parent}, {"times", times}, {"differs", differs}};
  for (size_t at = 0; count > 1 && at < sizeof scenes / sizeof *scenes; at++)
    if (strcmp(args[1], scenes[at].name) == 0) scenes[at].run();
  return 0;
}

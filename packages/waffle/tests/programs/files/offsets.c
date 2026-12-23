/* Reading and writing at a place, at the end, and nothing at all. */
#define _GNU_SOURCE 1
#include "files.h"
#include <dirent.h>
#include <sys/file.h>
#include <sys/uio.h>
#include <sys/wait.h>

static char buffer[16];
/* No program has memory there. */
#define NOWHERE ((void *)(intptr_t)-16)
#define HUGE_OFFSET (1LL << 60)

static void positioned(void) {
  put("data", "abcdef");
  int fd = open("data", O_RDWR);
  MUST(lseek(fd, 3, SEEK_SET) == 3);
  COUNT(pread(fd, buffer, 2, 1));
  printf("read \"%s\"\n", buffer);
  COUNT(pwrite(fd, "XY", 2, 1));
  COUNT(lseek(fd, 0, SEEK_CUR));
  COUNT(read(fd, buffer, 2));
  printf("read \"%s\"\n", buffer);
  COUNT(lseek(fd, 0, SEEK_CUR));
  show("data");
  COUNT(pwrite(fd, "Z", 1, 8192));
  printf("now %lld bytes\n", size_of("data"));
  int zeros = 0;
  char byte = 1;
  for (off_t at = 6; at < 8192 && pread(fd, &byte, 1, at) == 1; at++) zeros += byte == 0;
  printf("%d zeros in the hole\n", zeros);
  COUNT(pread(fd, buffer, 1, 8193));
}

static void appending(void) {
  put("data", "abcdef");
  int fd = open("data", O_RDWR | O_APPEND);
  MUST(lseek(fd, 3, SEEK_SET) == 3);
  COUNT(pread(fd, buffer, 2, 0));
  COUNT(lseek(fd, 0, SEEK_CUR));
  COUNT(write(fd, "XY", 2));
  COUNT(lseek(fd, 0, SEEK_CUR));
  show("data");
  MUST(lseek(fd, 1, SEEK_SET) == 1);
  COUNT(read(fd, buffer, 2));
  printf("read \"%s\"\n", buffer);
}
/* Linux adds it at the end whatever the place is, and says so in its manual under BUGS. */
static void appending_at(void) {
  put("data", "abcdef");
  int fd = open("data", O_RDWR | O_APPEND);
  COUNT(pwrite(fd, "XY", 2, 1));
  COUNT(lseek(fd, 0, SEEK_CUR));
  show("data");
}

static void refused(void) {
  int ends[2];
  put("data", "abcdef");
  MUST(mkdir("dir", 0755) == 0);
  int file = open("data", O_RDWR), dir = open("dir", O_RDONLY), closed = open("data", O_RDONLY);
  int reads = open("data", O_RDONLY), writes = open("data", O_WRONLY);
  MUST(pipe(ends) == 0 && file >= 0 && dir >= 0 && reads >= 0 && writes >= 0);
  int in = ends[0], out = ends[1];
  MUST(close(closed) == 0);
  COUNT(pread(file, buffer, 1, -1));
  COUNT(pread(dir, buffer, 1, -1));
  COUNT(pread(in, buffer, 1, -1));
  COUNT(pread(closed, buffer, 1, -1));
  COUNT(pread(file, buffer, 1, HUGE_OFFSET));
  COUNT(pread(dir, buffer, 1, HUGE_OFFSET));
  COUNT(pread(in, buffer, 1, HUGE_OFFSET));
  COUNT(pread(writes, buffer, 1, 0));
  COUNT(read(dir, buffer, 1));
  COUNT(read(writes, buffer, 1));
  COUNT(pwrite(file, "x", 1, -1));
  COUNT(pwrite(out, "x", 1, -1));
  COUNT(pwrite(out, "x", 1, 0));
  COUNT(pwrite(reads, "x", 1, 0));
  COUNT(write(reads, "x", 1));
  COUNT(write(dir, "x", 1));
  show("data");
}
/* Linux has a limit for each file system. Ours is the same for all, in docs/host-abi.md. */
/* The furthest that a file can reach is the same for each of our file systems. On Linux each has its own. */
static void too_far(void) {
#ifndef __wasi__
  puts("Linux leaves this to the file system");
#endif
  put("data", "abc");
  int file = open("data", O_RDWR);
  COUNT(pwrite(file, "x", 1, HUGE_OFFSET));
  COUNT(ftruncate(file, HUGE_OFFSET));
  COUNT(size_of("data"));
  show("data");
}

static void nothing(void) {
  static const int flags[] = {O_RDWR, O_RDWR | O_APPEND};
  for (int at = 0; at < 2; at++) {
    put("data", "seed");
    int fd = open("data", flags[at]);
    MUST(lseek(fd, 1, SEEK_SET) == 1);
    struct stat before = stat_of("data");
    usleep(20000);
    COUNT(write(fd, "", 0));
    COUNT(pwrite(fd, "", 0, 10));
    COUNT(writev(fd, NOWHERE, 0));
    COUNT(lseek(fd, 0, SEEK_CUR));
    struct stat after = stat_of("data");
    printf("size %lld, mtime %s\n", (long long)after.st_size,
           before.st_mtim.tv_nsec == after.st_mtim.tv_nsec ? "stays" : "moved");
    close(fd);
  }
}

static void bad_memory(void) {
  int ends[2];
  put("data", "abcdef");
  int fd = open("data", O_RDWR), more = open("data", O_WRONLY | O_APPEND);
  struct iovec half[2] = {{"no", 2}, {NOWHERE, 4}};
  MUST(lseek(fd, 2, SEEK_SET) == 2 && pipe(ends) == 0);
  COUNT(read(fd, NOWHERE, 1));
  COUNT(pread(fd, NOWHERE, 1, 0));
  COUNT(write(fd, NOWHERE, 1));
  COUNT(write(more, NOWHERE, 1));
  COUNT(writev(fd, NOWHERE, 1));
  COUNT(pwrite(fd, NOWHERE, 1, 0));
  COUNT(write(ends[1], NOWHERE, 2));
  MUST(write(ends[1], "p", 1) == 1);
  COUNT(read(ends[0], NOWHERE, 1));
  COUNT(read(ends[0], buffer, 1));
  COUNT(lseek(fd, 0, SEEK_CUR));
  COUNT(lseek(more, 0, SEEK_CUR));
  /* How much of the first part gets there is up to the system, but nothing of the second. */
  int fresh = open("fresh", O_RDWR | O_CREAT, 0644);
  ssize_t count = writev(fresh, half, 2);
  printf("half a list: %s\n", count == 2 || (count < 0 && errno == EFAULT) ? "nothing of the bad part" : "wrong");
  printf("%s\n", size_of("fresh") == (count < 0 ? 0 : count) ? "its size fits" : "its size is wrong");
  show("data");
}

/* It answers its error instead of setting it. */
static long allocate(int fd, off_t at, off_t length) {
  int error = posix_fallocate(fd, at, length);
  errno = error;
  return error ? -1 : 0;
}
static void only_files(void) {
  int ends[2];
  put("data", "abcdef");
  MUST(mkdir("dir", 0755) == 0 && pipe(ends) == 0);
  int file = open("data", O_RDWR), dir = open("dir", O_RDONLY), out = ends[1];
  TRY(ftruncate(dir, 1));
  TRY(ftruncate(out, 1));
  TRY(allocate(dir, 0, 1));
  TRY(allocate(out, 0, 1));
  COUNT(lseek(out, 0, SEEK_CUR));
  COUNT(lseek(file, -1, SEEK_SET));
  COUNT(lseek(file, 0, SEEK_CUR));
  printf("fdopendir of a file: %s\n", fdopendir(file) ? "ok" : error_name(errno));
}

/* A child holds every kind of lock while this one reads and writes. */
static void locked(void) {
  int ready[2], done[2];
  char byte;
  put("data", "ABCD");
  MUST(pipe(ready) == 0 && pipe(done) == 0);
  fflush(stdout);
  pid_t child = fork();
  MUST(child >= 0);
  if (child == 0) {
    close(done[1]);
    close(ready[0]);
    struct flock all = {.l_type = F_WRLCK, .l_whence = SEEK_SET};
    int first = open("data", O_RDWR), second = open("data", O_RDWR);
    int has_both = fcntl(first, F_SETLK, &all) == 0 && flock(second, LOCK_EX | LOCK_NB) == 0;
    if (write(ready[1], has_both ? "y" : "n", 1) != 1) _exit(1);
    _exit(read(done[0], &byte, 1) == 0 ? 0 : 1);
  }
  close(done[0]);
  close(ready[1]);
  printf("the child has both locks: %d\n", read(ready[0], &byte, 1) == 1 && byte == 'y');
  int fd = open("data", O_RDWR | O_NONBLOCK), more = open("data", O_WRONLY | O_APPEND | O_NONBLOCK);
  COUNT(flock(fd, LOCK_EX | LOCK_NB) < 0);
  COUNT(pread(fd, buffer, 4, 0));
  COUNT(pwrite(fd, "Z", 1, 0));
  COUNT(write(more, "E", 1));
  COUNT(ftruncate(fd, 5));
  show("data");
  close(done[1]);
  int status = 0;
  MUST(waitpid(child, &status, 0) == child);
  printf("the child held them to the end: %d\n", WIFEXITED(status) && WEXITSTATUS(status) == 0);
}

SCENES({"positioned", positioned}, {"appending", appending}, {"appending-at", appending_at}, {"refused", refused},
       {"too-far", too_far}, {"nothing", nothing}, {"bad-memory", bad_memory}, {"only-files", only_files},
       {"locked", locked})

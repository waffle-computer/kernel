/* Making files shorter and longer, by name and by descriptor. */
#define _GNU_SOURCE 1
#include "files.h"
#include <sys/resource.h>

#define FAR_AWAY (1LL << 62)
static void print_bytes(const char *path) {
  unsigned char bytes[16];
  int fd = open(path, O_RDONLY);
  ssize_t count = read(fd, bytes, sizeof bytes);
  printf("%s:", path);
  for (ssize_t at = 0; at < count; at++) printf(bytes[at] ? " %c" : " .", bytes[at]);
  printf(" (%lld)\n", size_of(path));
  close(fd);
}
static long allocate(int fd, off_t at, off_t length) {
  int error = posix_fallocate(fd, at, length);
  errno = error;
  return error ? -1 : 0;
}

static void by_name(void) {
  put("file", "abcdef");
  MUST(mkdir("dir", 0755) == 0 && symlink("dir", "link") == 0 && symlink("gone", "dangling") == 0);
  TRY(truncate("file", 3));
  TRY(truncate("file", 5));
  print_bytes("file");
  TRY(truncate("dir", 0));
  TRY(truncate("link/", 0));
  TRY(truncate("missing", 0));
  TRY(truncate("file/", 0));
  TRY(truncate("dangling", 0));
  stats("gone");
  TRY(truncate("file", -1));
  TRY(truncate("missing", -1));
  put("locked", "abc");
  MUST(chmod("locked", 0444) == 0);
  TRY(truncate("locked", 0));
  COUNT(size_of("locked"));
  COUNT(size_of("file"));
}
static void by_descriptor_name(void) {
  char path[32], slash[40];
  put("file", "hello");
  put("locked", "abc");
  MUST(mkdir("dir", 0755) == 0 && chmod("locked", 0444) == 0);
  int fd = open("file", O_RDONLY), dir = open("dir", O_RDONLY), locked = open("locked", O_RDONLY);
  MUST(fd >= 0 && dir >= 0 && locked >= 0);
  snprintf(path, sizeof path, "/dev/fd/%d", fd);
  TRY(truncate(path, 3));
  snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
  TRY(truncate(path, 1));
  COUNT(size_of("file"));
  TRY(truncate(path, -1));
  snprintf(slash, sizeof slash, "%s/", path);
  TRY(truncate(slash, 0));
  snprintf(path, sizeof path, "/dev/fd/%d", dir);
  TRY(truncate(path, 0));
  snprintf(path, sizeof path, "/dev/fd/%d", locked);
  TRY(truncate(path, 0));
  TRY(truncate("/dev/fd/99", 0));
  TRY(truncate("/dev/null", 0));
  /* It needs no descriptor of its own. */
  struct rlimit few;
  MUST(getrlimit(RLIMIT_NOFILE, &few) == 0);
  few.rlim_cur = 32;
  MUST(setrlimit(RLIMIT_NOFILE, &few) == 0);
  while (dup(fd) >= 0);
  printf("no descriptor is left: %s\n", error_name(errno));
  snprintf(path, sizeof path, "/dev/fd/%d", fd);
  TRY(truncate(path, 2));
  TRY(truncate("file", 4));
  COUNT(size_of("file"));
}
static void by_descriptor(void) {
  put("file", "abcdef");
  int fd = open("file", O_RDWR), reads = open("file", O_RDONLY);
  MUST(lseek(fd, 3, SEEK_SET) == 3);
  TRY(ftruncate(fd, 3));
  TRY(ftruncate(fd, 8));
  print_bytes("file");
  TRY(ftruncate(fd, 0));
  print_bytes("file");
  COUNT(lseek(fd, 0, SEEK_CUR));
  COUNT(write(fd, "x", 1));
  print_bytes("file");
  TRY(ftruncate(fd, -1));
  TRY(ftruncate(reads, 0));
  TRY(ftruncate(-1, -1));
  TRY(chmod("file", 0400));
  TRY(ftruncate(fd, 1));
  COUNT(size_of("file"));
}
/* It makes a file longer and never shorter. */
static void allocating(void) {
  put("file", "abcdef");
  int fd = open("file", O_RDWR), reads = open("file", O_RDONLY);
  MUST(lseek(fd, 3, SEEK_SET) == 3);
  TRY(allocate(fd, 1, 1));
  print_bytes("file");
  TRY(allocate(fd, 6, 2));
  print_bytes("file");
  COUNT(lseek(fd, 0, SEEK_CUR));
  TRY(allocate(fd, 0, 0));
  TRY(allocate(fd, -1, 1));
  TRY(allocate(fd, 1, -1));
  TRY(allocate(fd, FAR_AWAY, FAR_AWAY));
  TRY(allocate(reads, 0, 1));
  TRY(allocate(-1, 0, 1));
  print_bytes("file");
  int ends[2], dir = open(".", O_RDONLY);
  MUST(pipe(ends) == 0);
  TRY(allocate(dir, 0, 1));
  TRY(allocate(ends[1], 0, 1));
}
enum { MEGABYTE = 1 << 20 };
/* Bytes on both sides of every sixteenth megabyte. Only the megabytes there are written, so that a small disk is enough. */
static void large(void) {
  static char block[MEGABYTE];
  static const long long marks[] = {0, 16LL * MEGABYTE - 1, 16LL * MEGABYTE, 32LL * MEGABYTE, 48LL * MEGABYTE - 1};
  int fd = open("large", O_RDWR | O_CREAT, 0644);
  memset(block, 'b', sizeof block);
  for (int at = 0; at < 48; at++)
    if (at % 16 == 0 || at % 16 == 15) MUST(pwrite(fd, block, MEGABYTE, (off_t)at * MEGABYTE) == MEGABYTE);
  for (int at = 0; at < 5; at++) MUST(pwrite(fd, &"ABCDE"[at], 1, marks[at]) == 1);
  COUNT(size_of("large"));
  long long others = 0, zeros = 0;
  char found[6] = "";
  MUST(lseek(fd, 0, SEEK_SET) == 0);
  for (ssize_t count; (count = read(fd, block, sizeof block)) > 0;)
    for (ssize_t at = 0; at < count; at++) {
      if (block[at] == 'b') others++;
      else if (block[at] == 0) zeros++;
      else if (strlen(found) < 5) found[strlen(found)] = block[at];
    }
  printf("\"%s\", %lld others and %lld zeros\n", found, others, zeros);
  TRY(ftruncate(fd, 1));
  TRY(ftruncate(fd, 16LL * MEGABYTE + 2));
  COUNT(pread(fd, block, 4, 16LL * MEGABYTE - 1));
  printf("zeros: %d\n", block[0] == 0 && block[1] == 0 && block[2] == 0);
  TRY(ftruncate(fd, 1));
  TRY(unlink("large"));
  COUNT(pread(fd, found, 4, 0));
}
/* A hole takes no room. */
static void sparse(void) {
  char byte = 1;
  int fd = open("sparse", O_RDWR | O_CREAT, 0644);
  COUNT(pwrite(fd, "Z", 1, 5LL << 30));
  COUNT(size_of("sparse"));
  COUNT(pread(fd, &byte, 1, 1LL << 30));
  printf("a zero: %d\n", byte == 0);
  COUNT(pread(fd, &byte, 1, 5LL << 30));
  printf("%c, and it takes less than a megabyte: %d\n", byte, stat_of("sparse").st_blocks * 512LL < MEGABYTE);
  TRY(ftruncate(fd, 4));
  COUNT(size_of("sparse"));
}

/* How much room files take, in units of 512 bytes. */
static long long blocks_of(const char *path) {
  struct stat about;
  int fd = open(path, O_RDONLY);
  MUST(fd >= 0 && fstat(fd, &about) == 0 && close(fd) == 0);
  long long blocks = stat_of(path).st_blocks;
  if (blocks != about.st_blocks) printf("%s has %lld blocks when it is open\n", path, (long long)about.st_blocks);
  return blocks;
}
static void takes(const char *path, int length) {
  static char bytes[2 * 4096];
  int fd = open(path, O_WRONLY | O_CREAT, 0644);
  MUST(length <= (int)sizeof bytes && write(fd, bytes, length) == length);
  close(fd);
  printf("%d bytes: %lld\n", length, blocks_of(path));
}
static void room(void) {
  takes("empty", 0);
  takes("one", 1);
  takes("a page", 4096);
  takes("more", 4097);
  int fd = open("holes", O_RDWR | O_CREAT, 0644);
  TRY(ftruncate(fd, 16 * MEGABYTE));
  COUNT(blocks_of("holes"));
  for (int at = 1; at <= 13; at += 4) MUST(pwrite(fd, "Z", 1, at * MEGABYTE) == 1);
  COUNT(blocks_of("holes"));
  TRY(ftruncate(fd, 9 * MEGABYTE));
  COUNT(blocks_of("holes"));
  TRY(ftruncate(fd, 1));
  COUNT(blocks_of("holes"));
  COUNT(pwrite(fd, "Z", 1, 0));
  COUNT(blocks_of("holes"));
  COUNT(blocks_of("/dev/null"));
  COUNT(blocks_of("/proc/self/stat"));
}

/* How long a file can be is the same for each of our file systems. On Linux each has its own limit. */
static void too_long(void) {
#ifndef __wasi__
  puts("Linux leaves this to the file system");
#endif
  char path[32];
  put("file", "abc");
  put("locked", "abc");
  MUST(chmod("locked", 0400) == 0);
  int fd = open("file", O_RDWR);
  snprintf(path, sizeof path, "/dev/fd/%d", fd);
  TRY(truncate("file", FAR_AWAY));
  TRY(truncate(path, FAR_AWAY));
  TRY(ftruncate(fd, FAR_AWAY));
  COUNT(size_of("file"));
  TRY(truncate("locked", FAR_AWAY));
}

SCENES({"by-name", by_name}, {"by-descriptor-name", by_descriptor_name}, {"by-descriptor", by_descriptor},
       {"allocating", allocating}, {"too-long", too_long}, {"large", large}, {"sparse", sparse},
       {"room", room})

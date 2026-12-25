/* A program beside the page: it changes the way to a file, takes locks, or reads what the page replaces. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define SPOT "/work/spot"
#define REAL "/work/real"
#define SYSTEM "/usr/bin"
#define DATA "/work/data"
#define GO_ON "/work/go-on"
#define BYTES 200000

static int is_there(const char *path) {
  struct stat found;
  return stat(path, &found) == 0;
}
static int note(const char *path) {
  int fd = open(path, O_WRONLY | O_CREAT, 0644);
  return fd < 0 || close(fd) != 0;
}
static void nap(void) {
  struct timespec left = {0, 1000000};
  nanosleep(&left, NULL);
}
static int failed(const char *what) {
  printf("%s: %s\n", what, strerror(errno));
  return 1;
}

/* A directory of its own is one of the system's half of the time. */
static int swap(void) {
  long turns = 0;
  for (; !is_there(GO_ON); turns++) {
    if (rename(SPOT, REAL)) return failed("rename away");
    if (symlink(SYSTEM, SPOT)) return failed("symlink");
    if (unlink(SPOT)) return failed("unlink");
    if (rename(REAL, SPOT)) return failed("rename back");
  }
  puts(turns > 0 ? "swapped" : "not once");
  return 0;
}
/* Has the whole file until it is told to go on. Then it waits for a range that the page has. */
static int lock(void) {
  int fd = open(DATA, O_RDWR);
  if (fd < 0 || flock(fd, LOCK_EX)) return failed("flock");
  if (note("/work/locked")) return failed("note");
  while (!is_there(GO_ON)) nap();
  if (flock(fd, LOCK_UN)) return failed("unlock");
  struct flock range = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_start = 5, .l_len = 10};
  if (fcntl(fd, F_SETLK, &range) == 0) return failed("nobody has the range");
  if (fcntl(fd, F_SETLKW, &range)) return failed("range");
  puts("has the range");
  return 0;
}
/* Every time it reads the file, all of it is one letter. */
static int look(void) {
  static char bytes[BYTES + 1];
  long looks = 0;
  for (; !is_there(GO_ON); looks++) {
    int fd = open(DATA, O_RDONLY);
    if (fd < 0) return failed("open");
    size_t size = 0;
    for (ssize_t more; (more = read(fd, bytes + size, sizeof bytes - size)) > 0;) size += more;
    close(fd);
    if (size != BYTES) return failed("size");
    for (size_t at = 1; at < size; at++)
      if (bytes[at] != bytes[0]) return failed("a part of another one");
    if (looks == 0 && note("/work/looks")) return failed("note");
  }
  puts(looks > 0 ? "all whole" : "not once");
  return 0;
}

int main(int count, char **words) {
  if (count != 2) return 2;
  if (!strcmp(words[1], "swap")) return swap();
  if (!strcmp(words[1], "lock")) return lock();
  return look();
}

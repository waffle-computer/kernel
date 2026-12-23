/* Files in memory without a name: `memfd_create`. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>

#include "pieces.h"
/* Another program that these scenes start: this one. `fork(` stands here because the runner looks for it. */
#define SELF "/tests/shared-memory/memfd"
#define MANY 300

static void show_link(int fd) {
  char path[40], target[320];
  snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
  ssize_t length = readlink(path, target, sizeof target - 1);
  MUST(length > 0);
  target[length] = 0;
  if (length > 60) printf("link of %zd bytes\n", length);
  else printf("link %s\n", target);
}
static int again(int fd, int flags) {
  char path[40];
  snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
  return open(path, flags);
}

static void name(void) {
  char longest[251];
  memset(longest, 'n', sizeof longest);
  longest[250] = 0;
  printf("250 bytes: %s\n", outcome(memfd_create(longest, 0) >= 0));
  longest[249] = 0;
  int fd = memfd_create(longest, 0);
  printf("249 bytes: %s\n", outcome(fd >= 0));
  if (fd >= 0) show_link(fd);
  MUST((fd = memfd_create("", 0)) >= 0);
  show_link(fd);
  MUST((fd = memfd_create("a/b c", 0)) >= 0);
  show_link(fd);
  int copy = dup(fd);
  MUST(copy >= 0);
  show_link(copy);
  const char *volatile nothing = NULL;
  printf("no name at all: %s\n", outcome(memfd_create(nothing, 0) >= 0));
}

static void flags(void) {
  int plain = memfd_create("plain", 0), closing = memfd_create("closing", MFD_CLOEXEC);
  MUST(plain >= 0 && closing >= 0);
  printf("without a flag it stays after exec: %d\n", (fcntl(plain, F_GETFD) & FD_CLOEXEC) == 0);
  printf("with MFD_CLOEXEC it does not: %d\n", (fcntl(closing, F_GETFD) & FD_CLOEXEC) != 0);
  printf("open for reading and writing: %d\n", (fcntl(plain, F_GETFL) & O_ACCMODE) == O_RDWR);
  printf("an unknown flag: %s\n", outcome(memfd_create("unknown", 0x40) >= 0));
}

static void fresh(void) {
  int fd = memfd_create("fresh", 0);
  struct stat about;
  char byte;
  MUST(fd >= 0 && fstat(fd, &about) == 0);
  printf("a regular file: %d, bytes: %lld, names: %d\n", S_ISREG(about.st_mode),
         (long long)about.st_size, (int)about.st_nlink);
  printf("position %lld\n", (long long)lseek(fd, 0, SEEK_CUR));
  printf("read at the end: %zd\n", read(fd, &byte, 1));
  MUST(pwrite(fd, "end", 3, 5) == 3);
  printf("after a write behind the end: %s\n", bytes_at(fd, 0, 8));
  int other = memfd_create("fresh", 0);
  struct stat of_other;
  MUST(other >= 0 && fstat(fd, &about) == 0 && fstat(other, &of_other) == 0);
  printf("the same name is another file: %d, with %lld bytes\n", about.st_ino != of_other.st_ino,
         (long long)of_other.st_size);
}

static void opened_again(void) {
  int fd = memfd_create("again", 0);
  char bytes[8] = "";
  MUST(fd >= 0 && write(fd, "abcdef", 6) == 6);
  int reader = again(fd, O_RDONLY);
  MUST(reader >= 0);
  printf("a position of its own: %lld\n", (long long)lseek(reader, 0, SEEK_CUR));
  MUST(read(reader, bytes, 3) == 3);
  printf("read %s, and the first one stays at %lld\n", bytes, (long long)lseek(fd, 0, SEEK_CUR));
  printf("write to the one for reading: %s\n", outcome(write(reader, "x", 1) == 1));
  MUST(close(fd) == 0);
  printf("without the first one: %s\n", bytes_at(reader, 3, 3));
  int emptied = again(reader, O_RDWR | O_TRUNC);
  MUST(emptied >= 0);
  printf("emptied for both: %zd\n", pread(reader, bytes, 1, 0));
}

static int writes_on(struct other me, void *with) {
  int fd = *(int *)with;
  MUST(write(fd, "child", 5) == 5);
  tell(me.out);
  hear(me.in);
  return 0;
}
static void inherited(void) {
  int fd = memfd_create("inherited", 0);
  MUST(fd >= 0 && write(fd, "parent ", 7) == 7);
  struct other child = start(writes_on, &fd);
  hear(child.in);
  printf("one position for both: %lld\n", (long long)lseek(fd, 0, SEEK_CUR));
  printf("one file for both: %s\n", bytes_at(fd, 0, 12));
  tell(child.out);
  printf("child: %s\n", ending(&child));
}

/* The next program looks at both descriptors. */
static void next_program(int stays, int closes) {
  printf("the one that stays: %s\n", bytes_at(stays, 0, 4));
  printf("the one with MFD_CLOEXEC: %s\n", outcome(fcntl(closes, F_GETFD) >= 0));
}
static void executed(void) {
  int stays = memfd_create("stays", 0), closes = memfd_create("closes", MFD_CLOEXEC);
  char first[12], second[12];
  MUST(stays >= 0 && closes >= 0 && write(stays, "here", 4) == 4);
  snprintf(first, sizeof first, "%d", stays);
  snprintf(second, sizeof second, "%d", closes);
  fflush(stdout);
  execl(SELF, "memfd", "next", first, second, (char *)NULL);
  MUST(!"exec came back");
}

static void many(void) {
  static int all[MANY];
  int wrong = 0;
  for (int i = 0; i < MANY; i++) {
    all[i] = memfd_create("many", 0);
    MUST(all[i] >= 0);
    MUST(write(all[i], &i, sizeof i) == sizeof i);
  }
  for (int i = 0; i < MANY; i++) {
    int number = -1;
    MUST(pread(all[i], &number, sizeof number, 0) == sizeof number);
    wrong += number != i;
  }
  printf("%d at the same time, %d of them wrong\n", MANY, wrong);
}

int main(int argc, char **argv) {
  static const struct scene scenes[] = {
      {"name", name},           {"flags", flags},         {"fresh", fresh}, {"again", opened_again},
      {"inherited", inherited}, {"executed", executed}, {"many", many},
  };
  if (argc == 4 && strcmp(argv[1], "next") == 0) {
    next_program(atoi(argv[2]), atoi(argv[3]));
    return 0;
  }
  return PLAY(scenes, argc, argv);
}

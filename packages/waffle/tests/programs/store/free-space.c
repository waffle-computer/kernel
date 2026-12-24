/* What a program hears about the room on its disk. Others use that disk too, so it asks again until its own part shows. */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/statvfs.h>
#include <unistd.h>

enum { BYTES = 8 << 20, TRIES = 40 };

static void fail(const char *what) {
  perror(what);
  exit(1);
}
static fsblkcnt_t blocks_free(void) {
  struct statvfs now;
  if (statvfs(".", &now) != 0) fail("statvfs");
  return now.f_bfree;
}
/* No two blocks are alike, so no file system can store them in less. */
static void write_file(const char *name) {
  static unsigned words[BYTES / sizeof(unsigned)];
  static unsigned next = 1;
  for (size_t i = 0; i < sizeof words / sizeof *words; i++) {
    next = next * 1664525u + 1013904223u;
    words[i] = next ^ (next >> 15);
  }
  int fd = open(name, O_CREAT | O_TRUNC | O_WRONLY, 0644);
  if (fd < 0) fail("open");
  if (write(fd, words, sizeof words) != sizeof words) fail("write");
  close(fd);
  /* Not fsync: btrfs counts what is written only with the next commit of all files. */
  sync();
}
static int numbers_fit(void) {
  struct statvfs now;
  if (statvfs(".", &now) != 0) fail("statvfs");
  return now.f_bsize > 0 && now.f_blocks > 0 && now.f_bfree <= now.f_blocks &&
         now.f_bavail <= now.f_bfree;
}

int main(void) {
  printf("the numbers fit each other: %d\n", numbers_fit());
  struct statvfs folder, file;
  int is_less = 0, is_back = 0, is_same = 0;
  for (int i = 0; i < TRIES && !(is_less && is_back && is_same); i++) {
    fsblkcnt_t before = blocks_free();
    write_file("large");
    fsblkcnt_t with = blocks_free();
    is_less |= with < before;
    int fd = open("large", O_RDONLY);
    if (fd < 0 || fstatvfs(fd, &file) != 0 || statvfs(".", &folder) != 0) fail("fstatvfs");
    is_same |= file.f_blocks == folder.f_blocks && file.f_bsize == folder.f_bsize;
    close(fd);
    if (unlink("large") != 0) fail("unlink");
    sync();
    is_back |= blocks_free() > with;
  }
  printf("a file takes room: %d\n", is_less);
  printf("an open file is on the same disk: %d\n", is_same);
  printf("a deleted one gives it back: %d\n", is_back);
  return 0;
}

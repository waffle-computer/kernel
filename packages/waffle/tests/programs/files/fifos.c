/* Named pipes as files: making them, opening them and what they refuse. */
#define _GNU_SOURCE 1
#include "files.h"

static void making(void) {
  umask(027);
  TRY(mkfifo("one", 0666));
  printf("a %s with %04o\n", kind_of(stat_of("one")), mode_of("one"));
  TRY(mkfifo("one", 0666));
  MUST(mkdir("dir", 0755) == 0 && symlink("gone", "dangling") == 0);
  TRY(mkfifo("dir", 0666));
  TRY(mkfifo("dangling", 0666));
  TRY(mkfifo("missing/one", 0666));
  TRY(mkfifo("dir/one", 0666));
  TRY(chmod("dir", 0500));
  TRY(mkfifo("dir/two", 0666));
  TRY(chmod("dir", 0700));
  TRY(link("one", "two"));
  printf("one file: %d\n", is_same(stat_of("one"), stat_of("two")));
  TRY(rename("two", "three"));
  TRY(unlink("three"));
  lstats("one");
}
static void opening(void) {
  char text[4] = "";
  MUST(mkfifo("fifo", 0644) == 0 && mkfifo("locked", 0444) == 0);
  OPEN("fifo", O_WRONLY | O_NONBLOCK);
  OPEN("fifo", O_RDONLY | O_NONBLOCK);
  OPEN("fifo", O_RDONLY | O_NONBLOCK | O_DIRECTORY);
  OPEN("fifo", O_RDONLY | O_NONBLOCK | O_TRUNC);
  OPEN("fifo", O_WRONLY | O_CREAT | O_EXCL);
  OPEN("locked", O_WRONLY | O_NONBLOCK);
  OPEN("locked", O_RDONLY | O_NONBLOCK | O_TRUNC);
  OPEN("locked", O_RDONLY | O_NONBLOCK);
  int both = open("fifo", O_RDWR);
  MUST(both >= 0);
  OPEN("fifo", O_WRONLY | O_NONBLOCK);
  COUNT(write(both, "abc", 3));
  OPEN("fifo", O_RDWR | O_TRUNC);
  COUNT(read(both, text, 3));
  puts(text);
  COUNT(lseek(both, 0, SEEK_CUR));
  COUNT(size_of("fifo"));
}
static void resizing(void) {
  MUST(mkfifo("fifo", 0644) == 0);
  TRY(truncate("fifo", 0));
  TRY(truncate("fifo", 5));
  int both = open("fifo", O_RDWR);
  TRY(ftruncate(both, 0));
  TRY(truncate("/dev/null", 0));
}
/* Not a file, whoever may write it. */
static void resizing_locked(void) {
  MUST(mkfifo("locked", 0444) == 0);
  TRY(truncate("locked", 0));
}

SCENES({"making", making}, {"opening", opening}, {"resizing", resizing},
       {"resizing-locked", resizing_locked})

/* `/dev/fd/N`, `/proc/self/fd/N`, `/dev/stdout`: names of what is open, not links to a path. */
#define _GNU_SOURCE 1
#include "files.h"

static char name_text[40];
static const char *name_of(const char *format, int fd) {
  snprintf(name_text, sizeof name_text, format, fd);
  return name_text;
}
static void same_line(const char *what, const char *path, int fd) {
  struct stat open_one, named, link;
  MUST(fstat(fd, &open_one) == 0);
  if (stat(path, &named) != 0) {
    printf("%s: %s\n", what, error_name(errno));
    return;
  }
  printf("%s is the open one: %d, and itself a %s\n", what, is_same(open_one, named) && open_one.st_mode == named.st_mode,
         lstat(path, &link) == 0 ? kind_of(link) : "nothing");
}
static void looking(void) {
  struct stat found;
  put("file", "hello");
  MUST(mkdir("dir", 0755) == 0);
  int file = open("file", O_RDONLY), dir = open("dir", O_RDONLY), ends[2];
  MUST(file >= 0 && dir >= 0 && pipe(ends) == 0);
  same_line("/dev/stdin", "/dev/stdin", 0);
  same_line("/dev/stdout", "/dev/stdout", 1);
  same_line("/dev/stderr", "/dev/stderr", 2);
  same_line("/dev/fd/1", "/dev/fd/1", 1);
  same_line("/dev/fd/FILE", name_of("/dev/fd/%d", file), file);
  same_line("/proc/self/fd/FILE", name_of("/proc/self/fd/%d", file), file);
  same_line("/dev/fd/DIR", name_of("/dev/fd/%d", dir), dir);
  same_line("/dev/fd/DIR/", name_of("/dev/fd/%d/", dir), dir);
  same_line("/dev/fd/PIPE", name_of("/dev/fd/%d", ends[0]), ends[0]);
  same_line("/dev/fd/FILE/", name_of("/dev/fd/%d/", file), file);
  same_line("/dev/fd/0FILE", name_of("/dev/fd/0%d", file), file);
  same_line("/proc/self/fd/0FILE", name_of("/proc/self/fd/0%d", file), file);
  same_line("/dev/fd/99", "/dev/fd/99", file);
  same_line("/dev/fd/FILE/x", name_of("/dev/fd/%d/x", file), file);
  MUST(unlink("file") == 0);
  same_line("a removed one", name_of("/dev/fd/%d", file), file);
  printf("and has %d links\n", fstat(file, &found) == 0 ? (int)found.st_nlink : -1);
}
static void opened(const char *what, const char *path, int flags) {
  int fd = open(path, flags, 0644);
  printf("%s: %s\n", what, fd < 0 ? error_name(errno) : "ok");
  if (fd >= 0) close(fd);
}
static void opening(void) {
  put("file", "hello");
  MUST(mkdir("dir", 0755) == 0);
  put("dir/inside", "x");
  int fd = open("file", O_RDWR), dir = open("dir", O_RDONLY);
  opened("not followed", name_of("/dev/fd/%d", fd), O_RDONLY | O_NOFOLLOW);
  opened("a new one", name_of("/dev/fd/%d", fd), O_WRONLY | O_CREAT | O_EXCL);
  opened("a folder for writing", name_of("/dev/fd/%d", dir), O_WRONLY);
  opened("a folder", name_of("/dev/fd/%d", dir), O_RDONLY | O_DIRECTORY);
  opened("a file in it", name_of("/dev/fd/%d/inside", dir), O_RDONLY);
  opened("a file as a folder", name_of("/dev/fd/%d", fd), O_RDONLY | O_DIRECTORY);
  opened("a number that is not open", "/dev/fd/99", O_RDONLY);
  opened("the same, to make", "/dev/fd/99", O_WRONLY | O_CREAT);
  opened("no number", "/dev/fd/x", O_WRONLY | O_CREAT);
  show("file");
  opened("emptied", name_of("/dev/fd/%d", fd), O_RDONLY | O_TRUNC);
  COUNT(size_of("file"));
}
static void opening_pipes(void) {
  char text[8] = "";
  int ends[2];
  MUST(pipe(ends) == 0 && fcntl(ends[0], F_SETFL, O_NONBLOCK) == 0);
  opened("a pipe's end to write, opened to read", name_of("/dev/fd/%d", ends[1]), O_RDONLY | O_NONBLOCK);
  int again = open(name_of("/dev/fd/%d", ends[0]), O_WRONLY | O_CREAT | O_TRUNC, 0644);
  COUNT(write(again, "abc", 3));
  COUNT(read(ends[0], text, sizeof text));
}
/* As a shell opens them for `>`, `>>` and with `set -C`. */
static void devices(void) {
  char text[4] = "abc";
  int null = open("/dev/null", O_WRONLY | O_CREAT | O_TRUNC, 0644), full = open("/dev/full", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  COUNT(write(null, "x", 1));
  COUNT(write(full, "x", 1));
  COUNT(write(full, "", 0));
  OPEN("/dev/null", O_RDWR | O_CREAT);
  OPEN("/dev/zero", O_RDONLY | O_TRUNC);
  OPEN("/dev/null", O_WRONLY | O_CREAT | O_EXCL);
  OPEN("/dev/null", O_RDONLY | O_DIRECTORY);
  OPEN("/dev/null/x", O_WRONLY | O_CREAT);
  int zero = open("/dev/zero", O_RDONLY);
  COUNT(read(zero, text, 3));
  printf("zeros: %d\n", !text[0] && !text[1] && !text[2]);
  COUNT(read(full, text, 3));
  COUNT(pread(open("/dev/null", O_RDONLY), text, 3, 0));
  COUNT(lseek(null, 5, SEEK_SET));
}

SCENES({"looking", looking}, {"opening", opening}, {"opening-pipes", opening_pipes}, {"devices", devices})

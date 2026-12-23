/* Modes: who gets which, who may do what with them, and what an open file keeps. */
#define _GNU_SOURCE 1
#include "files.h"
#include <dirent.h>
#include <sys/wait.h>

static char buffer[16];
#define MODE(path) printf("%s is %04o\n", path, mode_of(path))

static void changing(void) {
  put("target", "x");
  MUST(link("target", "alias") == 0 && symlink("alias", "link") == 0 && mkdir("dir", 0755) == 0);
  TRY(chmod("link", 0754));
  MODE("target");
  MODE("alias");
  printf("%d links, and the link itself is %04o\n", (int)stat_of("target").st_nlink,
         (unsigned)link_of("link").st_mode & 07777);
  TRY(chmod("target/", 0600));
  TRY(chmod("absent", 0600));
  TRY(chmod("target", 0177));
  MODE("target");
  OPEN("target", O_RDONLY);
  OPEN("target", O_WRONLY);
  TRY(chmod("target", 0400));
  OPEN("target", O_RDONLY);
  OPEN("target", O_RDWR);
  TRY(chmod("dir", 01777));
  MODE("dir");
  TRY(mkdir("shared", 01777));
  MODE("shared");
  put("dir/own", "x");
  TRY(unlink("dir/own"));
}
/* An open file goes on whatever becomes of its mode and its name. */
static void open_keeps(void) {
  MUST(mkdir("dir", 0755) == 0);
  put("dir/file", "secret");
  int fd = open("dir/file", O_RDWR);
  TRY(chmod("dir/file", 0));
  OPEN("dir/file", O_RDONLY);
  COUNT(pread(fd, buffer, 6, 0));
  COUNT(pwrite(fd, "S", 1, 0));
  TRY(ftruncate(fd, 3));
  TRY(chmod("dir", 0400));
  stats("dir/file");
  stats("dir/missing");
  OPEN("dir/new", O_WRONLY | O_CREAT);
  TRY(chmod("dir", 0700));
  printf("the same file: %d\n", ({
           struct stat of_fd;
           fstat(fd, &of_fd) == 0 && is_same(of_fd, stat_of("dir/file"));
         }));
  COUNT(read(fd, buffer, 6));
}
static void unlinked(void) {
  struct stat found;
  put("file", "text");
  int fd = open("file", O_RDONLY);
  TRY(unlink("file"));
  TRY(fchmod(fd, 0640));
  MUST(fstat(fd, &found) == 0);
  printf("%04o, %d links, %lld bytes\n", (unsigned)found.st_mode & 07777, (int)found.st_nlink,
         (long long)found.st_size);
  COUNT(read(fd, buffer, sizeof buffer));
  stats("file");
}
/* `/dev/fd/N` opens the file once more, and with a place of its own. */
static void once_more(void) {
  static const char *const forms[] = {"/dev/fd/%d", "/proc/self/fd/%d", "/dev//fd/%d"};
  char path[32], text[9] = "";
  put("file", "one\ntwo\n");
  int fd = open("file", O_RDONLY);
  for (int at = 0; at < 3; at++) {
    MUST(lseek(fd, 0, SEEK_SET) == 0 && read(fd, text, 4) == 4);
    snprintf(path, sizeof path, forms[at], fd);
    int again = open(path, O_RDONLY);
    MUST(again >= 0);
    printf(forms[at], 0);
    printf(" reads %zd", read(again, text, 8));
    printf(", then the first %zd\n", read(fd, text, 8));
    close(again);
  }
  snprintf(path, sizeof path, "/dev/fd/%d", fd);
  int writes = open(path, O_WRONLY);
  printf("for writing: %s\n", writes >= 0 ? "ok" : error_name(errno));
  if (writes >= 0) COUNT(write(writes, "ONE", 3));
  int appends = open(path, O_WRONLY | O_APPEND | O_NONBLOCK), flags = O_APPEND | O_NONBLOCK;
  printf("new flags on the new one: %d, on the first: %d\n", (fcntl(appends, F_GETFL) & flags) == flags,
         (fcntl(fd, F_GETFL) & flags) != 0);
  TRY(chmod("file", 0400));
  printf("for writing, once it is read-only: %s\n", open(path, O_WRONLY) >= 0 ? "ok" : error_name(errno));
  TRY(unlink("file"));
  printf("once it is removed: %s\n", open(path, O_RDONLY) >= 0 ? "ok" : error_name(errno));
}
/* Another process, with a file that both have. */
static void child_sees(void) {
  put("file", "secret");
  int fd = open("file", O_RDWR);
  TRY(chmod("file", 0));
  fflush(stdout);
  pid_t child = fork();
  MUST(child >= 0);
  if (child == 0) {
    OPEN("file", O_RDONLY);
    MODE("file");
    COUNT(read(fd, buffer, 6));
    COUNT(pwrite(fd, "S", 1, 0));
    TRY(ftruncate(fd, 0));
    TRY(chmod("file", 0600));
    fflush(stdout);
    _exit(0);
  }
  int status = 0;
  MUST(waitpid(child, &status, 0) == child && status == 0);
  MODE("file");
  COUNT(size_of("file"));
}
/* The creating open may write whatever the mode says. The next one may not. */
static void resizing(void) {
  int made = open("made", O_RDWR | O_CREAT | O_EXCL, 0444);
  COUNT(write(made, "seven b", 7));
  TRY(ftruncate(made, 1));
  COUNT(size_of("made"));
  OPEN("made", O_WRONLY);
  TRY(truncate("made", 0));
  put("changed", "seven b");
  int fd = open("changed", O_WRONLY);
  TRY(chmod("changed", 0444));
  TRY(ftruncate(fd, 2));
  COUNT(size_of("changed"));
  OPEN("changed", O_WRONLY);
  int none = open("none", O_RDWR | O_CREAT, 0);
  COUNT(write(none, "created", 7));
  printf("none is %04o\n", mode_of("none"));
  OPEN("none", O_WRONLY);
}
/* Files may carry these bits on Linux. Our kernel has nobody who could use them (docs/permissions.md). */
static void special_bits(void) {
  put("file", "x");
  MUST(mkdir("dir", 0755) == 0);
  TRY(chmod("file", 04755));
  TRY(chmod("file", 02755));
  TRY(chmod("dir", 02755));
  MODE("file");
  MODE("dir");
}
/* A folder that was opened first can still be listed. */
static void listing(void) {
  MUST(mkdir("dir", 0755) == 0);
  put("dir/file", "x");
  DIR *before = opendir("dir");
  TRY(chmod("dir", 0300));
  printf("opendir: %s\n", opendir("dir") ? "ok" : error_name(errno));
  int count = 0;
  while (readdir(before)) count++;
  printf("the one opened before has %d names\n", count);
  show("dir/file");
  TRY(chmod("dir", 0500));
  printf("opendir: %s\n", opendir("dir") ? "ok" : error_name(errno));
  OPEN("dir/new", O_WRONLY | O_CREAT);
  TRY(unlink("dir/file"));
  TRY(chmod("dir", 0700));
}
/* A rename changes two folders, and asks both. */
static void moving_out(void) {
  MUST(mkdir("locked", 0755) == 0 && mkdir("free", 0755) == 0);
  put("locked/file", "x");
  MUST(chmod("locked", 0500) == 0);
  TRY(rename("locked/file", "free/file"));
  stats("locked/file");
  stats("free/file");
  MUST(chmod("locked", 0700) == 0);
}
static void moving_in(void) {
  MUST(mkdir("locked", 0755) == 0 && mkdir("free", 0755) == 0);
  put("free/file", "new");
  put("locked/old", "old");
  MUST(chmod("locked", 0500) == 0);
  TRY(rename("free/file", "locked/file"));
  TRY(rename("free/file", "locked/old"));
  show("free/file");
  show("locked/old");
  MUST(chmod("locked", 0700) == 0);
}
/* A child and a program that it starts have the mask as it is at that moment. */
static void say_mask(const char *who) {
  mode_t mask = umask(022);
  umask(mask);
  printf("%s has %03o\n", who, (unsigned)mask);
  fflush(stdout);
}
static void started(void) { say_mask("the program it became"); }
static void mask_handed_on(void) {
  umask(027);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    say_mask("the child");
    umask(077);
    execl("/tests/files/modes", "modes", "started", (char *)NULL);
    _exit(127);
  }
  int status = 0;
  MUST(child > 0 && waitpid(child, &status, 0) == child && status == 0);
  say_mask("the parent still");
}

SCENES({"changing", changing}, {"open-keeps", open_keeps}, {"unlinked", unlinked}, {"once-more", once_more},
       {"child-sees", child_sees}, {"resizing", resizing}, {"special-bits", special_bits}, {"listing", listing},
       {"moving-out", moving_out}, {"moving-in", moving_in}, {"mask-handed-on", mask_handed_on}, {"started", started})

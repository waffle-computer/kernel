/* A file system for reading only. Every change is refused with that reason, whoever asks and whatever the mode is. */
#define _GNU_SOURCE 1
#include "files.h"
#include <sys/statvfs.h>

/* The time zones are read-only on our kernel, and in the box in which cases run on Linux. */
#define AT "/usr/share/zoneinfo"
#define FILE_THERE AT "/UTC"
#define FOLDER_THERE AT "/Asia"

static void opening(void) {
  MUST(access(FILE_THERE, R_OK) == 0 && access(FOLDER_THERE, X_OK) == 0);
  OPEN(FILE_THERE, O_RDONLY);
  OPEN(FILE_THERE, O_RDONLY | O_TRUNC);
  OPEN(FILE_THERE, O_RDONLY | O_CREAT);
  OPEN(FILE_THERE, O_WRONLY | O_CREAT | O_EXCL);
  OPEN(AT "/New", O_WRONLY | O_CREAT);
  OPEN(AT "/New", O_RDONLY);
  OPEN(FOLDER_THERE, O_WRONLY);
  OPEN(FOLDER_THERE, O_RDONLY | O_TRUNC);
  OPEN(FOLDER_THERE, O_RDONLY | O_DIRECTORY);
  TRY(access(FILE_THERE, F_OK));
  TRY(access(FILE_THERE, R_OK));
  TRY(access(FILE_THERE, X_OK));
  int fd = open(FILE_THERE, O_RDONLY);
  char path[32];
  snprintf(path, sizeof path, "/dev/fd/%d", fd);
  printf("once more, emptied: %s\n", open(path, O_RDONLY | O_TRUNC) < 0 ? error_name(errno) : "ok");
  printf("not empty: %d\n", size_of(FILE_THERE) > 0);
}
/* Nobody may write there by the mode either, but the file system is asked first. */
static void before_modes(void) {
  OPEN(FILE_THERE, O_WRONLY);
  OPEN(FILE_THERE, O_RDWR);
  TRY(access(FILE_THERE, W_OK));
  TRY(access(FOLDER_THERE, W_OK));
  TRY(truncate(FILE_THERE, 0));
  TRY(truncate(FILE_THERE, 1LL << 60));
  int fd = open(FILE_THERE, O_RDONLY);
  char path[32];
  snprintf(path, sizeof path, "/dev/fd/%d", fd);
  printf("once more, for writing: %s\n", open(path, O_WRONLY) < 0 ? error_name(errno) : "ok");
  printf("not empty: %d\n", size_of(FILE_THERE) > 0);
}
static void changing(void) {
  put("file", "x");
  struct stat before = stat_of(FILE_THERE);
  struct timespec now[2] = {{0, UTIME_NOW}, {0, UTIME_NOW}};
  TRY(mkdir(AT "/new", 0755));
  TRY(mkdir(FOLDER_THERE, 0755));
  TRY(unlink(FILE_THERE));
  TRY(rmdir(FOLDER_THERE));
  TRY(rename(FILE_THERE, AT "/New"));
  TRY(rename("file", AT "/New"));
  TRY(rename(FILE_THERE, "moved"));
  TRY(link(FILE_THERE, AT "/New"));
  TRY(symlink("UTC", AT "/New"));
  TRY(symlink("UTC", FILE_THERE));
  TRY(mkfifo(AT "/new", 0644));
  TRY(mkfifo(FILE_THERE, 0644));
  TRY(chmod(FILE_THERE, 0600));
  TRY(utimensat(AT_FDCWD, FILE_THERE, now, 0));
  int fd = open(FILE_THERE, O_RDONLY);
  TRY(fchmod(fd, 0600));
  TRY(futimens(fd, now));
  TRY(ftruncate(fd, 0));
  struct stat after = stat_of(FILE_THERE);
  printf("nothing changed: %d\n", before.st_mode == after.st_mode && before.st_size == after.st_size &&
                                      before.st_mtime == after.st_mtime);
}
static void said_so(void) {
  struct statvfs found;
  TRY(statvfs(FILE_THERE, &found));
  printf("read-only: %d\n", (found.f_flag & ST_RDONLY) != 0);
  int fd = open(FILE_THERE, O_RDONLY);
  TRY(fstatvfs(fd, &found));
  printf("read-only: %d\n", (found.f_flag & ST_RDONLY) != 0);
  TRY(statvfs("/work", &found));
  printf("read-only: %d\n", (found.f_flag & ST_RDONLY) != 0);
}

SCENES({"opening", opening}, {"before-modes", before_modes}, {"changing", changing}, {"said-so", said_so})

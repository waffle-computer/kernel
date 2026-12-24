/* Each call becomes one line of output: its words, and what came of it. */
#ifndef FILES_H
#define FILES_H
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define HELPER __attribute__((unused)) static
#define NAMED(error) \
  case error:        \
    return #error

HELPER const char *error_name(int error) {
  static char unnamed[24];
  switch (error) {
    NAMED(EACCES);
    NAMED(EAGAIN);
    NAMED(EBADF);
    NAMED(EBUSY);
    NAMED(EEXIST);
    NAMED(EFAULT);
    NAMED(EFBIG);
    NAMED(EINVAL);
    NAMED(EISDIR);
    NAMED(ELOOP);
    NAMED(EMFILE);
    NAMED(ENAMETOOLONG);
    NAMED(ENOENT);
    NAMED(ENOSPC);
    NAMED(ENOSYS);
    NAMED(ENOTDIR);
    NAMED(ENOTEMPTY);
    NAMED(ENOTSUP);
    NAMED(ENXIO);
    NAMED(EPERM);
    NAMED(ERANGE);
    NAMED(EROFS);
    NAMED(ESPIPE);
    NAMED(ETXTBSY);
    NAMED(EXDEV);
#ifdef __wasi__
    NAMED(ENOTCAPABLE);
#endif
  }
  snprintf(unnamed, sizeof unnamed, "error %d", error);
  return unnamed;
}

/* Whatever a case needs before it can begin. */
HELPER void must(int is_right, const char *what) {
  if (is_right) return;
  printf("could not begin: %s: %s\n", what, error_name(errno));
  exit(99);
}
#define MUST(what) must(!!(what), #what)

HELPER long said(const char *what, long long result, int is_number) {
  if (result < 0) printf("%s: %s\n", what, error_name(errno));
  else if (is_number) printf("%s: %lld\n", what, result);
  else printf("%s: ok\n", what);
  return result;
}
/* Whether it works, and the number that it answers. */
#define TRY(call) said(#call, (call), 0)
#define COUNT(call) said(#call, (call), 1)

/* Opens, says what came of it, and closes. */
HELPER void try_open(int dir, const char *path, int flags, mode_t mode, const char *what) {
  int fd = openat(dir, path, flags, mode);
  said(what, fd, 0);
  if (fd >= 0) close(fd);
}
#define OPEN(path, flags) try_open(AT_FDCWD, path, flags, 0644, "open " path " " #flags)
#define OPEN_AT(dir, path, flags) try_open(dir, path, flags, 0644, "open " path " in " #dir " " #flags)

HELPER void put(const char *path, const char *text) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  must(fd >= 0, path);
  must(write(fd, text, strlen(text)) == (ssize_t)strlen(text), path);
  close(fd);
}
/* What is in a file, or why it can't be read. */
HELPER void show_at(int dir, const char *path) {
  char text[256];
  int fd = openat(dir, path, O_RDONLY);
  ssize_t count = fd < 0 ? -1 : read(fd, text, sizeof text - 1);
  if (count < 0) {
    printf("%s: %s\n", path, error_name(errno));
  } else {
    text[count] = 0;
    printf("%s has \"%s\"\n", path, text);
  }
  if (fd >= 0) close(fd);
}
HELPER void show(const char *path) { show_at(AT_FDCWD, path); }

HELPER struct stat stat_of(const char *path) {
  struct stat found;
  must(stat(path, &found) == 0, path);
  return found;
}
HELPER struct stat link_of(const char *path) {
  struct stat found;
  must(lstat(path, &found) == 0, path);
  return found;
}
HELPER long long size_of(const char *path) { return stat_of(path).st_size; }
HELPER unsigned mode_of(const char *path) { return stat_of(path).st_mode & 07777; }
HELPER int is_same(struct stat one, struct stat other) {
  return one.st_dev == other.st_dev && one.st_ino == other.st_ino;
}
HELPER const char *kind_of(struct stat found) {
  switch (found.st_mode & S_IFMT) {
    case S_IFREG: return "file";
    case S_IFDIR: return "directory";
    case S_IFLNK: return "link";
    case S_IFIFO: return "fifo";
    case S_IFCHR: return "device";
    case S_IFSOCK: return "socket";
  }
  return "nothing known";
}
/* What `stat` or `lstat` finds at a path. */
HELPER void kind_line(const char *how, const char *path, int flags) {
  struct stat found;
  int result = fstatat(AT_FDCWD, path, &found, flags);
  printf("%s %s: %s\n", how, path, result == 0 ? kind_of(found) : error_name(errno));
}
HELPER void stats(const char *path) { kind_line("stat", path, 0); }
HELPER void lstats(const char *path) { kind_line("lstat", path, AT_SYMLINK_NOFOLLOW); }

typedef struct {
  const char *name;
  void (*run)(void);
} Scene;
/* Runs the scene that the first argument names. */
HELPER int run_scene(const Scene *scenes, int count, int argc, char **argv) {
  umask(022);
  for (int at = 0; at < count; at++) {
    if (argc < 2 || strcmp(scenes[at].name, argv[1]) != 0) continue;
    scenes[at].run();
    return fflush(stdout) == 0 ? 0 : 98;
  }
  fprintf(stderr, "no such scene\n");
  return 97;
}
#define SCENES(...)                                                         \
  int main(int argc, char **argv) {                                         \
    static const Scene scenes[] = {__VA_ARGS__};                            \
    return run_scene(scenes, sizeof scenes / sizeof scenes[0], argc, argv); \
  }
#endif

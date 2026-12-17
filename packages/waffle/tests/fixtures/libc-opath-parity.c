// Differential Linux-parity fixture for path-only descriptors: O_PATH, and
// O_SEARCH and O_EXEC, which open path-only as they do in musl on Linux. Built
// natively and against Waffle's libc; both print libc-opath-parity.expected.
// Every terminal and mode check names relative facts, never device numbers.
// /dev/console exists only on a booted system, so tests/fixtures/pid1-boot-guest.c
// checks it there.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <unistd.h>

#include "libc-fixture.h"

// glibc has no O_SEARCH or O_EXEC; musl spells both as O_PATH on Linux.
#ifndef O_SEARCH
#define O_SEARCH O_PATH
#endif
#ifndef O_EXEC
#define O_EXEC O_PATH
#endif
#ifndef TIOCGPTLCK
#define TIOCGPTLCK _IOR('T', 0x39, int)
#endif

enum { FILE_MODE = 0644, NO_MODE = 0, SLAVE_MODE = 0620 };
static const char data[] = "data";

static const char *error_name(int error) {
  switch (error) {
  case 0:
    return "ok";
  case EBADF:
    return "EBADF";
  case EACCES:
    return "EACCES";
  case EPERM:
    return "EPERM";
  case ENOENT:
    return "ENOENT";
  case ENOTTY:
    return "ENOTTY";
  default:
    return "other";
  }
}

// The error a call reports: "ok" when it succeeds, otherwise its errno name.
static const char *outcome(int result) {
  return error_name(result < 0 ? errno : 0);
}

static void create_file(const char *path, mode_t mode) {
  int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, FILE_MODE);
  check(fd >= 0, "create file");
  check(write(fd, data, sizeof data - 1) == sizeof data - 1, "write file");
  check(fchmod(fd, mode) == 0 && close(fd) == 0, "finish file");
}

// The descriptor names the same inode as the path, and nothing reads, writes
// or changes its mode through it.
static void check_path_only(const char *label, const char *path, int flags) {
  struct stat by_path, by_fd;
  check(stat(path, &by_path) == 0, "stat path");
  int fd = open(path, flags | O_CLOEXEC);
  check(fd >= 0, label);
  check(fstat(fd, &by_fd) == 0, "fstat path-only");
  char byte;
  const char *read_error = outcome((int)read(fd, &byte, 1));
  const char *write_error = outcome((int)write(fd, data, 1));
  const char *mode_error = outcome(fchmod(fd, FILE_MODE));
  int status = fcntl(fd, F_GETFL);
  say("%s: same-inode=%d read=%s write=%s fchmod=%s getfl-path=%d\n", label,
      by_fd.st_ino == by_path.st_ino && by_fd.st_dev == by_path.st_dev, read_error,
      write_error, mode_error, status >= 0 && (status & O_PATH) != 0);
  check(close(fd) == 0, "close path-only");
}

static void check_files(void) {
  create_file("opath-file", FILE_MODE);
  check_path_only("O_PATH file", "opath-file", O_PATH);
  check_path_only("O_SEARCH file", "opath-file", O_SEARCH);
  check_path_only("O_EXEC file", "opath-file", O_EXEC);

  create_file("opath-unreadable", NO_MODE);
  int fd = open("opath-unreadable", O_PATH | O_CLOEXEC);
  say("mode-0000 file: path-only=%s\n", fd >= 0 ? "ok" : error_name(errno));
  check(fd < 0 || close(fd) == 0, "close mode-0000");

  // A FIFO with no peer opens path-only at once instead of waiting for one.
  check(mkfifo("opath-fifo", FILE_MODE) == 0, "mkfifo");
  fd = open("opath-fifo", O_PATH | O_CLOEXEC);
  struct stat info;
  check(fd >= 0 && fstat(fd, &info) == 0, "path-only FIFO");
  say("fifo: path-only=ok fifo=%d\n", S_ISFIFO(info.st_mode));
  check(close(fd) == 0, "close FIFO");

  // A path-only directory still anchors relative lookups.
  check(mkdir("opath-dir", 0755) == 0, "mkdir");
  create_file("opath-dir/inner", FILE_MODE);
  int dir = open("opath-dir", O_PATH | O_DIRECTORY | O_CLOEXEC);
  check(dir >= 0, "path-only directory");
  int inner = openat(dir, "inner", O_RDONLY | O_CLOEXEC);
  char line[sizeof data] = {0};
  check(inner >= 0 && read(inner, line, sizeof line - 1) == sizeof data - 1, "read inner");
  say("directory: openat=%s content=%d\n", "ok", !strcmp(line, data));
  check(close(inner) == 0 && close(dir) == 0, "close directory");

  check(unlink("opath-dir/inner") == 0 && rmdir("opath-dir") == 0, "remove directory");
  check(unlink("opath-fifo") == 0 && unlink("opath-unreadable") == 0, "remove nodes");
  check(unlink("opath-file") == 0, "remove file");
}

// The /dev/pts entries other than the multiplexer, so a stray allocation shows.
static int count_terminals(void) {
  DIR *dir = opendir("/dev/pts");
  check(dir != NULL, "open /dev/pts");
  int count = 0;
  for (struct dirent *entry; (entry = readdir(dir));)
    count += entry->d_name[0] != '.' && strcmp(entry->d_name, "ptmx") != 0;
  check(closedir(dir) == 0, "close /dev/pts");
  return count;
}

// A path-only multiplexer allocates no terminal and answers no terminal ioctl.
static void check_multiplexer(const char *path) {
  int before = count_terminals();
  int fd = open(path, O_PATH | O_CLOEXEC);
  check(fd >= 0, "path-only multiplexer");
  int index = -1, locked = -1;
  const char *number = outcome(ioctl(fd, TIOCGPTN, &index));
  const char *lock = outcome(ioctl(fd, TIOCGPTLCK, &locked));
  const char *mode = outcome(fchmod(fd, FILE_MODE));
  say("%s path-only: allocated=%d TIOCGPTN=%s TIOCGPTLCK=%s fchmod=%s\n", path,
      count_terminals() - before, number, lock, mode);
  check(close(fd) == 0, "close multiplexer");
}

static void check_path_mode(const char *label, const char *path) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  check(fd >= 0, label);
  say("%s path-only: fchmod=%s\n", label, outcome(fchmod(fd, FILE_MODE)));
  check(close(fd) == 0, "close path-only device");
}

// fchmodat through a path-only /dev keeps the owner-or-root rule. Setting the
// current mode changes nothing even when the rule allows it.
static void check_dev_relative(int dev, const char *name, const char *label) {
  struct stat info;
  check(fstatat(dev, name, &info, 0) == 0, "stat through /dev");
  int result = fchmodat(dev, name, info.st_mode & 07777, 0);
  int allowed = geteuid() == 0 || info.st_uid == geteuid();
  say("fchmodat %s: follows-owner-rule=%d\n", label,
      allowed ? result == 0 : result < 0 && errno == EPERM);
}

static void check_terminals(void) {
  check_multiplexer("/dev/ptmx");
  check_multiplexer("/dev/pts/ptmx");

  int master = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
  check(master >= 0 && grantpt(master) == 0 && unlockpt(master) == 0, "allocate terminal");
  char slave_path[64];
  check(ptsname_r(master, slave_path, sizeof slave_path) == 0, "ptsname_r");
  check_path_mode("/dev/pts/N", slave_path);
  check_path_mode("/dev/ptmx", "/dev/ptmx");
  check_path_mode("/dev/pts/ptmx", "/dev/pts/ptmx");

  int slave = open(slave_path, O_RDWR | O_NOCTTY | O_CLOEXEC);
  check(slave >= 0, "open slave");
  say("opened slave: fchmod=%s\n", outcome(fchmod(slave, SLAVE_MODE)));

  int dev = open("/dev", O_PATH | O_DIRECTORY | O_CLOEXEC);
  check(dev >= 0, "path-only /dev");
  check_dev_relative(dev, slave_path + strlen("/dev/"), "pts/N");
  check(close(dev) == 0 && close(slave) == 0 && close(master) == 0, "close terminal");
}

int main(void) {
  check_files();
  check_terminals();
  return 0;
}

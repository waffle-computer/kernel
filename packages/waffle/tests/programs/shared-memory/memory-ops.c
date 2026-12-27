#define _GNU_SOURCE
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include "other.h"

/* A fork() shares the open description. Each round has two legal orders. */
static int compete(struct other me, void *argument) {
  int *files = argument;
  hear(me.in);
  MUST(fcntl(files[0], F_ADD_SEALS, F_SEAL_SHRINK) == 0);
  MUST(fcntl(files[1], F_ADD_SEALS, F_SEAL_GROW) == 0);
  MUST(posix_fallocate(files[2], 0, 65537) == 0);
  return 0;
}
static void concurrent(void) {
  int files[] = {memory_file(1), memory_file(0), memory_file(0)};
  struct other child = start(compete, files);
  tell(child.out);
  MUST(fcntl(files[0], F_ADD_SEALS, F_SEAL_GROW) == 0);
  int result = posix_fallocate(files[1], 0, 8193);
  MUST(result == 0 || result == EPERM);
  MUST(posix_fallocate(files[2], 0, 32769) == 0);
  MUST(strcmp(ending(&child), "status 0") == 0);
  MUST(fcntl(files[0], F_GET_SEALS) == (F_SEAL_SHRINK | F_SEAL_GROW));
  MUST(lseek(files[1], 0, SEEK_END) == (result == 0 ? 8193 : 0));
  MUST(ftruncate(files[1], 8194) == -1 && errno == EPERM);
  MUST(lseek(files[2], 0, SEEK_END) == 65537);
  puts("both seals, whole sizes");
}

static void allocate(void) {
  int fd = open("ordinary", O_CREAT | O_RDWR | O_TRUNC, 0600);
  MUST(fd >= 0 && write(fd, "abc", 3) == 3);
  MUST(posix_fallocate(fd, 1, 0) == EINVAL);
  const off_t length = 384 * 1024;
  MUST(posix_fallocate(fd, 1, length) == 0);
  MUST(posix_fallocate(fd, 8, 2) == 0);
  MUST(lseek(fd, 0, SEEK_CUR) == 3);
  MUST(lseek(fd, 0, SEEK_END) == length + 1);
  struct stat info;
  MUST(fstat(fd, &info) == 0 && info.st_blocks * 512LL >= length);
  MUST(!strcmp(bytes_at(fd, 0, 5), "abc.."));
  MUST(!strcmp(bytes_at(fd, length - 2, 3), "..."));
  int reader = open("ordinary", O_RDONLY);
  MUST(reader >= 0 && posix_fallocate(reader, 0, 1) == EBADF);
  MUST(close(reader) == 0 && posix_fallocate(reader, 0, 1) == EBADF);
  puts("bytes, offset and rights");
}

static void limits(void) {
  int fd = memory_file(0);
  MUST(fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE) == 0);
  MUST(posix_fallocate(fd, 7, 4096) == 0);
  MUST(ftruncate(fd, 2) == 0 && ftruncate(fd, 4) == 0);
  MUST(write(fd, "x", 1) == -1 && errno == EPERM);
  MUST(fcntl(fd, F_ADD_SEALS, F_SEAL_GROW) == 0);
  MUST(posix_fallocate(fd, 0, 4) == 0);
  MUST(posix_fallocate(fd, 4, 1) == EPERM);
  MUST(fcntl(fd, F_ADD_SEALS, F_SEAL_SHRINK) == 0);
  char path[64];
  snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
  MUST(open(path, O_TRUNC | O_RDWR) == -1 && errno == EPERM);
  MUST(lseek(fd, 0, SEEK_END) == 4);
  int future = memory_file(0);
  MUST(fcntl(future, F_ADD_SEALS, F_SEAL_FUTURE_WRITE) == 0);
  MUST(ftruncate(future, 1) == 0 && pwrite(future, "x", 1, 0) == -1 && errno == EPERM);
  puts("write and size seals");
}

static void reusable(void) {
  static char data[256 * 1024];
  for (int i = 0; i < 1100; i++) {
    int fd = memfd_create("reused", MFD_ALLOW_SEALING);
    MUST(fd >= 0 && fcntl(fd, F_GET_SEALS) == 0);
    MUST(write(fd, "x", 1) == 1);
    MUST(fcntl(fd, F_ADD_SEALS, F_SEAL_SHRINK) == 0);
    MUST(close(fd) == 0);
  }
  int fd = memfd_create("large", MFD_ALLOW_SEALING);
  MUST(fd >= 0 && write(fd, data, sizeof data) == sizeof data);
  MUST(fcntl(fd, F_ADD_SEALS, F_SEAL_GROW) == 0);
  MUST(pwrite(fd, data, sizeof data, 1) == -1 && errno == EPERM);
  MUST(fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE) == 0);
  MUST(pwrite(fd, data, sizeof data, 0) == -1 && errno == EPERM);
  MUST(close(fd) == 0);
  puts("fresh rows and sealed long writes");
}

static void executable(void) {
  int fd = memfd_create("exec", MFD_EXEC | MFD_ALLOW_SEALING);
  MUST(fd >= 0 && fcntl(fd, F_ADD_SEALS, F_SEAL_EXEC) == 0);
  MUST(fcntl(fd, F_GET_SEALS) == (F_SEAL_EXEC | F_SEAL_SHRINK | F_SEAL_GROW |
                                 F_SEAL_WRITE | F_SEAL_FUTURE_WRITE));
  MUST(fchmod(fd, 0600) == -1 && errno == EPERM);
  int no = memfd_create("no", MFD_NOEXEC_SEAL);
  MUST(no >= 0 && fcntl(no, F_GET_SEALS) == F_SEAL_EXEC);
  MUST(fchmod(no, 0600) == 0 && fchmod(no, 0700) == -1 && errno == EPERM);
  MUST(write(no, "a", 1) == 1);
  MUST(memfd_create("both", MFD_EXEC | MFD_NOEXEC_SEAL) == -1 && errno == EINVAL);
  puts("execute bits and implied seals");
}

int main(int argc, char **argv) {
  const struct scene scenes[] = {{"allocate", allocate}, {"limits", limits},
                                 {"executable", executable}, {"concurrent", concurrent},
                                 {"reuse", reusable}};
  return play(scenes, sizeof scenes / sizeof *scenes, argc, argv);
}

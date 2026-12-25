/* `sys/inotify.h`, which the C library does not have yet. */
#ifndef __wasm__
#include <sys/inotify.h>
#else
#include <errno.h>
#include <stdint.h>
#include <string.h>
enum {
  IN_ACCESS = 0x1, IN_MODIFY = 0x2, IN_ATTRIB = 0x4, IN_CLOSE_WRITE = 0x8, IN_CLOSE_NOWRITE = 0x10, IN_CLOSE = 0x18, IN_OPEN = 0x20,
  IN_MOVED_FROM = 0x40, IN_MOVED_TO = 0x80, IN_CREATE = 0x100, IN_DELETE = 0x200, IN_DELETE_SELF = 0x400, IN_MOVE_SELF = 0x800,
  IN_Q_OVERFLOW = 0x4000, IN_IGNORED = 0x8000, IN_ONLYDIR = 0x1000000, IN_DONT_FOLLOW = 0x2000000, IN_MASK_CREATE = 0x10000000,
  IN_MASK_ADD = 0x20000000, IN_ISDIR = 0x40000000, IN_UNMOUNT = 0x2000, IN_EXCL_UNLINK = 0x4000000,
  /* Not on Linux: all that is below a directory, with paths in place of names. */
  IN_RECURSIVE = 0x8000000,
};
#define IN_ONESHOT 0x80000000u
#define IN_RECURSIVE IN_RECURSIVE
#define IN_CLOEXEC O_CLOEXEC
#define IN_NONBLOCK O_NONBLOCK
struct inotify_event {
  int wd;
  uint32_t mask, cookie, len;
  char name[];
};
__attribute__((import_module("runtime_fs"), import_name("inotify_init1"))) int init_(int flags);
__attribute__((import_module("runtime_fs"), import_name("inotify_add_watch"))) int add_(int fd, const char *path, size_t length, uint32_t mask);
__attribute__((import_module("runtime_fs"), import_name("inotify_rm_watch"))) int remove_(int fd, int number);
static inline int answer(int result) { return result < 0 ? (errno = -result, -1) : result; }
static inline int inotify_init1(int flags) {
  if (flags & ~(IN_CLOEXEC | IN_NONBLOCK)) return errno = EINVAL, -1;
  return answer(init_((flags & IN_CLOEXEC ? 1 : 0) | (flags & IN_NONBLOCK ? 2 : 0)));
}
static inline int inotify_add_watch(int fd, const char *path, uint32_t mask) { return answer(add_(fd, path, strlen(path), mask)); }
static inline int inotify_rm_watch(int fd, int number) { return answer(remove_(fd, number)); }
#endif

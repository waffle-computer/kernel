// Resource limits for the native-compared fixtures. Natively these are Linux's prlimit and dup;
// in a guest they are the kernel's imports, because the libc the fixtures link against declares
// no rlimit API and its dup is F_DUPFD.
#ifndef WAFFLE_LIBC_LIMIT_FIXTURE_H
#define WAFFLE_LIBC_LIMIT_FIXTURE_H

#include <errno.h>
#include <stddef.h>
#include <unistd.h>

// One limit as Linux's struct rlimit64 lays it out.
struct limit {
  unsigned long long cur;
  unsigned long long max;
};

#ifdef __wasi__
// Linux's resource numbers.
enum {
  RLIMIT_CORE = 4,
  RLIMIT_NOFILE = 7,
  RLIMIT_AS = 9,
  RLIMIT_NLIMITS = 16,
};
#define RLIM_INFINITY (~0ULL)

__attribute__((import_module("runtime_proc"), import_name("prlimit"))) int
waffle_prlimit(int pid, int resource, const struct limit *next, struct limit *old);
__attribute__((import_module("runtime_proc"), import_name("dup"))) int waffle_dup(int fd);

static inline int process_limit(int pid, int resource, const struct limit *next,
                                struct limit *old) {
  int result = waffle_prlimit(pid, resource, next, old);
  if (result == 0)
    return 0;
  errno = -result;
  return -1;
}

static inline int plain_dup(int fd) {
  int result = waffle_dup(fd);
  if (result >= 0)
    return result;
  errno = -result;
  return -1;
}
#else
#include <sys/resource.h>
#include <sys/syscall.h>

static inline int process_limit(int pid, int resource, const struct limit *next,
                                struct limit *old) {
  return (int)syscall(SYS_prlimit64, pid, resource, next, old);
}

static inline int plain_dup(int fd) { return dup(fd); }
#endif

static inline int get_limit(int resource, struct limit *out) {
  return process_limit(0, resource, NULL, out);
}

static inline int set_limit(int resource, const struct limit *next) {
  return process_limit(0, resource, next, NULL);
}

// The error's name: musl and glibc word some strerror texts differently.
static inline const char *error_name(int error) {
  switch (error) {
  case 0:
    return "ok";
  case EBADF:
    return "EBADF";
  case EINVAL:
    return "EINVAL";
  case EMFILE:
    return "EMFILE";
  case EPERM:
    return "EPERM";
  case ESRCH:
    return "ESRCH";
  default:
    return "other";
  }
}

#endif

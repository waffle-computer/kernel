// Output helpers for the resource-limit fixtures.
#ifndef WAFFLE_LIBC_LIMIT_FIXTURE_H
#define WAFFLE_LIBC_LIMIT_FIXTURE_H

#include <errno.h>
#include <sys/resource.h>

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

// Prints "<label>=<soft>/<hard>": rlim_t's width in a format differs between C libraries.
static inline void say_limit(const char *label, const struct rlimit *limit) {
  say("%s=%llu/%llu\n", label, (unsigned long long)limit->rlim_cur,
      (unsigned long long)limit->rlim_max);
}

#endif

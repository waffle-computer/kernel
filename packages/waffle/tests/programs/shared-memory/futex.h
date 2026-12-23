/* Waiting for a word in memory, as Linux and as WebAssembly have it. */
#pragma once
#include <stdint.h>
#include <time.h>

#include "pieces.h"
#define FOR_EVER (-1)

#ifdef __wasm__
static inline const char *wait_for(int *word, int value, int limit_ms) {
  static const char *const results[] = {"woken", "changed", "late"};
  int64_t limit = limit_ms < 0 ? -1 : limit_ms * INT64_C(1000000);
  return results[__builtin_wasm_memory_atomic_wait32(word, value, limit)];
}
static inline int wake(int *word, int count) {
  return (int)__builtin_wasm_memory_atomic_notify(word, (unsigned)count);
}
#else
#include <linux/futex.h>
#include <sys/syscall.h>
static inline const char *wait_for(int *word, int value, int limit_ms) {
  struct timespec limit = {limit_ms / 1000, limit_ms % 1000 * 1000000L};
  long result = syscall(SYS_futex, word, FUTEX_WAIT, value, limit_ms < 0 ? NULL : &limit, NULL, 0);
  /* WebAssembly has no other word for a wait that a handler ended. */
  if (result == 0 || errno == EINTR) return "woken";
  if (errno == EAGAIN) return "changed";
  return errno == ETIMEDOUT ? "late" : error_name(errno);
}
static inline int wake(int *word, int count) {
  return (int)syscall(SYS_futex, word, FUTEX_WAKE, count, NULL, NULL, 0);
}
#endif

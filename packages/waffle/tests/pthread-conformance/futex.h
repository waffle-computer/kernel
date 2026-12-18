// One futex wait, as Linux and as Waffle's threads make it. Include fixture.h first.
#include <stdint.h>
#include <time.h>

typedef enum { woken, mismatch, timed_out } Answer;

#ifdef __wasi__
static Answer futex_wait(_Atomic int *word, int expected, int64_t timeout_ns) {
  return __builtin_wasm_memory_atomic_wait32((int *)word, expected, timeout_ns);
}
#else
#include <linux/futex.h>
#include <sys/syscall.h>
static Answer futex_wait(_Atomic int *word, int expected, int64_t timeout_ns) {
  struct timespec left = {timeout_ns / 1000000000, timeout_ns % 1000000000};
  if (!syscall(SYS_futex, word, FUTEX_WAIT_PRIVATE, expected, timeout_ns < 0 ? NULL : &left))
    return woken;
  REQUIRE(errno == EAGAIN || errno == ETIMEDOUT);
  return errno == EAGAIN ? mismatch : timed_out;
}
#endif

/* A wait on a word of memory, as the C library makes it: a futex on Linux, and an instruction in WebAssembly. */
#include <limits.h>
#include <stdint.h>

enum answer { WOKEN, OTHER_VALUE, TIME_IS_OVER };
enum { FOREVER = -1 };
static const char *const ANSWERS[] = {"woken", "another value", "time is over"};

#ifdef __wasi__
static inline enum answer wait_32(_Atomic int32_t *word, int32_t expected, int64_t ns) {
  return __builtin_wasm_memory_atomic_wait32((int32_t *)word, expected, ns);
}
static inline enum answer wait_64(_Atomic int64_t *word, int64_t expected, int64_t ns) {
  return __builtin_wasm_memory_atomic_wait64((long long *)word, expected, ns);
}
static inline int wake(void *word, int most) { return __builtin_wasm_memory_atomic_notify(word, most); }
#else
#include <linux/futex.h>
#include <sys/syscall.h>
static inline enum answer wait_32(_Atomic int32_t *word, int32_t expected, int64_t ns) {
  struct timespec time = {ns / 1000000000, ns % 1000000000};
  if (syscall(SYS_futex, word, FUTEX_WAIT_PRIVATE, expected, ns < 0 ? NULL : &time) == 0) return WOKEN;
  if (errno == EAGAIN) return OTHER_VALUE;
  if (errno == ETIMEDOUT) return TIME_IS_OVER;
  give_up("futex");
  return WOKEN;
}
/* Linux has none for 64 bits. The upper half is compared before. */
static inline enum answer wait_64(_Atomic int64_t *word, int64_t expected, int64_t ns) {
  if (*word != expected) return OTHER_VALUE;
  return wait_32((_Atomic int32_t *)word, (int32_t)expected, ns);
}
static inline int wake(void *word, int most) { return syscall(SYS_futex, word, FUTEX_WAKE_PRIVATE, most); }
#endif

/* A thread that waits on one of two words, and what it was told. */
struct sleeper {
  pthread_t thread;
  int is_wide;
  int64_t ns;
  atomic_int begins, is_over, answer;
};
static _Atomic int64_t wide;
static _Atomic int32_t narrow;
static void *sleeps(void *arg) {
  struct sleeper *self = arg;
  self->begins = 1;
  self->answer = self->is_wide ? wait_64(&wide, 0, self->ns) : wait_32(&narrow, 0, self->ns);
  self->is_over = 1;
  return NULL;
}
static inline void begin_sleep(struct sleeper *self) {
  self->thread = start(sleeps, self);
  until(&self->begins, 1);
}
static inline void *word_of(const struct sleeper *self) { return self->is_wide ? (void *)&wide : (void *)&narrow; }
/* Nobody can see from outside that a thread sleeps by now. So it goes on until the wake finds somebody. */
static inline int wake_one(struct sleeper *self) {
  int count = 0;
  for (int64_t end = now_ms() + PATIENCE_MS; count == 0 && now_ms() < end; rest(1)) count = wake(word_of(self), 1);
  return count;
}

/* The calls of a memory group. A program without one may have them, and hears that they aren't there. Linux has none of them. */
#ifndef __wasi__
#include <stdio.h>
int main(void) {
  puts("no memory groups");
  return 1;
}
#else
#include <errno.h>
#include <stdint.h>
#include <stdio.h>

#define CALL(name, ...) \
  __attribute__((__import_module__("runtime_shm"), __import_name__(#name))) int32_t name(__VA_ARGS__)
CALL(group_grow, uint32_t pages);
CALL(shm_create, uint32_t size, uint32_t align, uint32_t *made);
CALL(shm_attach, uint32_t handle, uint32_t *at);
CALL(shm_detach, uint32_t handle);
CALL(shm_pin, uint32_t handle, uint32_t *pin);
CALL(shm_route, uint32_t pin, uint32_t pid);
CALL(shm_route_group, uint32_t pin);
CALL(shm_accept, uint32_t pin, uint32_t *got);
CALL(shm_unpin, uint32_t pin);
CALL(shm_publish, uint32_t kind, uint32_t first, uint32_t second, uint32_t about, uint32_t *token);
CALL(shm_publication_open, uint32_t token, uint32_t kind, uint32_t *got);
CALL(shm_withdraw, uint32_t token);
CALL(futex_wait32, const uint32_t *word, int32_t expected, int64_t time);
CALL(futex_wait64, const uint64_t *word, int64_t expected, int64_t time);
CALL(futex_wake, const uint32_t *word, uint32_t count);
CALL(futex_watch, const uint32_t *word, int32_t expected, uint32_t *watch);
CALL(futex_unwatch, uint32_t watch);
CALL(parallelism, void);

int main(void) {
  uint32_t out[8] = {0}, word = 0;
  uint64_t wide = 0;
  const int32_t answers[] = {
      group_grow(1),
      shm_create(64, 8, out),
      shm_attach(1, out),
      shm_detach(1),
      shm_pin(1, out),
      shm_route(1, 1),
      shm_route_group(1),
      shm_accept(1, out),
      shm_unpin(1),
      shm_publish(1, 1, 1, 0, out),
      shm_publication_open(1, 1, out),
      shm_withdraw(1),
      futex_wait32(&word, 1, 0),
      futex_wait64(&wide, 1, 0),
      futex_wake(&word, 1),
      futex_watch(&word, 0, out),
      futex_unwatch(1),
      parallelism(),
  };
  int count = sizeof answers / sizeof *answers, missing = 0;
  for (int at = 0; at < count; at++) missing += answers[at] == ENOSYS;
  printf("%d calls, %d of them say ENOSYS\n", count, missing);
}
#endif

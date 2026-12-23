/* One thread breaks, and with it the whole program. With `both`, two do it at the same moment. */
#include <pthread.h>
#include "common.h"
#include <signal.h>
#include <stdatomic.h>

static atomic_int ready, wanted = 1;

static void *breaks(void *unused) {
  (void)unused;
  atomic_fetch_add(&ready, 1);
  while (atomic_load(&ready) < atomic_load(&wanted)) continue;
  __builtin_trap();
}
__attribute__((noinline)) static int deep(int depth) {
  static volatile int sink, limit;
  if (limit < 0) return 0;
  int below = deep(depth + 1);
  sink += below;
  return below ^ depth;
}
static void *falls(void *unused) {
  (void)unused;
  return (void *)(intptr_t)deep(0);
}

int main(int count, char **args) {
  begin();
  no_core();
  const char *way = count > 1 ? args[1] : "one";
  puts("before");
  pthread_t thread;
  if (strcmp(way, "both") == 0) atomic_store(&wanted, 2);
  if (pthread_create(&thread, NULL, strcmp(way, "stack") == 0 ? falls : breaks, NULL) != 0) return 1;
  if (strcmp(way, "both") == 0) breaks(NULL);
  pthread_join(thread, NULL);
  puts("after");
  return 0;
}

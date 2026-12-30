/* What `getrusage(RUSAGE_CHILDREN)` says. The C library of these programs does not ask the kernel's import for it yet. */
#include "common.h"
#include <stdint.h>
#ifndef __wasm__
#include <sys/resource.h>
#include <sys/syscall.h>
#endif

enum { WORK_MS = 150, SOME_MS = 100, TICK_MS = 10, SLACK_MS = 2 * TICK_MS };
/* Its last bytes are behind the end of all memory. */
#define WRONG_ADDRESS ((void *)(uintptr_t)(UINT32_MAX - 3))

#ifdef __wasm__
__attribute__((import_module("runtime_proc"), import_name("children_cpu_time"))) int32_t raw_children_time(void *nanoseconds);
static long children_ms(void) {
  uint64_t nanoseconds = UINT64_MAX;
  int error = raw_children_time(&nanoseconds);
  return error ? -error : (long)(nanoseconds / MS_NS);
}
static int error_of_wrong_address(void) { return raw_children_time(WRONG_ADDRESS); }
#else
static long ms_of(struct timeval time) { return time.tv_sec * 1000L + time.tv_usec / 1000; }
static long children_ms(void) {
  struct rusage used;
  return getrusage(RUSAGE_CHILDREN, &used) == 0 ? ms_of(used.ru_utime) + ms_of(used.ru_stime) : -errno;
}
/* Without the C library, which may look at the address itself. */
static int error_of_wrong_address(void) { return syscall(SYS_getrusage, RUSAGE_CHILDREN, WRONG_ADDRESS) == 0 ? 0 : errno; }
#endif
/* By its own time and not by the clock, because a process that waits for its turn uses none. */
static long own_ms(void) {
  static char text[TEXT];
  unsigned long user, system;
  read_path("/proc/self/stat", text, sizeof text);
  const char *rest_of_line = strrchr(text, ')');
  int found = sscanf(rest_of_line + 2, "%*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %lu %lu", &user, &system);
  return found == 2 ? (long)(user + system) * TICK_MS : -1;
}
static void work(void) {
  static volatile unsigned sum;
  long begun = own_ms();
  while (own_ms() - begun < WORK_MS)
    for (unsigned step = 0; step < 100000; step++) sum += step;
}
/* It works, and so does its own child, one after the other. */
static pid_t family(void) {
  pid_t child = checked(fork());
  if (child != 0) return child;
  pid_t below = checked(fork());
  if (below == 0) {
    work();
    _exit(0);
  }
  end_of(below);
  work();
  _exit(3);
}

int main(int count, char **args) {
  begin();
  if (count > 1) {
    printf("the next program: %d\n", children_ms() == atol(args[1]));
    return 0;
  }
  long long begun = now_ms();
  printf("without children: %ld\n", children_ms());
  pid_t child = family();
  until_zombie(child);
  printf("before the wait: %ld\n", children_ms());
  puts(end_of(child));
  long got = children_ms();
  printf("the time of the child and of its child: %d\n", got >= 2 * SOME_MS && got <= now_ms() - begun + SLACK_MS);
  child = checked(fork());
  if (child == 0) {
    printf("a forked child: %ld\n", children_ms());
    _exit(0);
  }
  puts(end_of(child));
  printf("a wrong address is EFAULT: %d\n", error_of_wrong_address() == EFAULT);
  static char told[24];
  snprintf(told, sizeof told, "%ld", children_ms());
  char *command[] = {"children-time", told, NULL};
  execv(path_of("children-time"), command);
  give_up("execv");
}

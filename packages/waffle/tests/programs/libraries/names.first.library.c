#include "../linking/library.h"
#include "names.h"
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>

enum { MEBIBYTE = 1 << 20 };

static void says(const char *text) { fprintf(stdout, "%s\n", text); }
static int reads_clocks(struct timespec *steady, struct timespec *wall) {
  return clock_gettime(CLOCK_MONOTONIC, steady) | clock_gettime(CLOCK_REALTIME, wall);
}
static int has_clocks(clockid_t steady, clockid_t wall) {
  return steady == CLOCK_MONOTONIC && wall == CLOCK_REALTIME;
}
static int reads_errno(void) { return errno; }
static void fails(void) { open("/there/is/no/such/file", O_RDONLY); }
static void sets_errno(int number) { errno = number; }

/* The program would run without it on Linux, and the library asks first. */
__attribute__((weak)) int program_adds(int number);
static int asks_program(int number) { return program_adds ? program_adds(number) : -1; }

#ifdef __wasm__
/* The linker's names for the ends of the stack. With the stack at the very beginning, the lower one is 0. */
extern char __stack_low, __stack_high;
static int is_between_ends(uintptr_t at) {
  return (uintptr_t)&__stack_low <= at && at < (uintptr_t)&__stack_high;
}
#else
/* Linux has no such names. */
static int is_between_ends(uintptr_t at) { return at != 0; }
#endif
static int is_on_stack(void) {
  volatile char here = 1;
  return is_between_ends((uintptr_t)&here);
}

static _Alignas(MEBIBYTE) char written[4] = {1, 2, 3, 4};
static _Alignas(MEBIBYTE) char zeros[MEBIBYTE + 1];
/* Volatile, or the compiler answers from what it has asked for itself, and nobody looks at the memory. */
static char *volatile places[] = {written, zeros};
static int is_aligned(void) {
  return ((uintptr_t)places[0] | (uintptr_t)places[1]) % MEBIBYTE == 0;
}
static int is_whole(void) {
  const char *four = places[0], *all = places[1];
  for (int at = 0; at < 4; at++)
    if (four[at] != at + 1) return 0;
  for (size_t at = 0; at < sizeof zeros; at++)
    if (all[at] != 0) return 0;
  return 1;
}

FOR_ALL int triple(int number) { return number * 3; }
FOR_ALL int thrice(int number) __attribute__((alias("triple")));
static int (*name(int which))(int) { return which == 0 ? triple : thrice; }

/* The second library has a function of this name too. */
FOR_ALL const char *twin(void) { return "the first one's"; }
static const char *asks_twin(void) {
  const char *(*volatile address)(void) = twin;
  return address();
}

static int is_waiting_for_end;
static void says_when_it_ends(void) { is_waiting_for_end = 1; }
__attribute__((destructor)) static void end(void) {
  if (is_waiting_for_end) puts("a library hears of it");
}

static const struct first all = {says,         reads_clocks, has_clocks, reads_errno, fails,     sets_errno,
                                 asks_program, is_on_stack,  is_aligned, is_whole,    name,      asks_twin,
                                 says_when_it_ends};
__attribute__((constructor)) static void construct(void) {
  library_checkpoint();
  names_first(&all);
}

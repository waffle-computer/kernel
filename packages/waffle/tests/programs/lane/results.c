/*
 * A handler that runs before a call returns finds what the call has told, and that stays when the handler jumps out. The call lets a
 * waiting signal through, so its handler runs in it. It is made as the kernel offers it, for a C library may copy the answer once more.
 */
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#ifdef __linux__
#include <sys/syscall.h>
#include <unistd.h>
static int change_mask(int how, const uint64_t *set, uint64_t *before) {
  return (int)syscall(SYS_rt_sigprocmask, how, set, before, sizeof *set);
}
#else
__attribute__((import_module("runtime_proc"), import_name("signal_mask"))) int change_mask(
    int how, const uint64_t *set, uint64_t *before);
#endif

static const uint64_t ONLY = 1ull << (SIGUSR1 - 1);
static const uint64_t NOTHING_YET = ~0ull;
static volatile uint64_t before, seen;
static volatile sig_atomic_t runs;
static sigjmp_buf back;
static void look(int signal) {
  runs++;
  seen = before;
}
static void jump(int signal) {
  look(signal);
  siglongjmp(back, 1);
}
static const char *told(uint64_t mask) {
  if (mask == NOTHING_YET) return "nothing";
  return mask & ONLY ? "that it was blocked" : "that it wasn't blocked";
}
static void lets_through(const char *what, void (*handler)(int)) {
  sigset_t held;
  sigemptyset(&held);
  sigaddset(&held, SIGUSR1);
  signal(SIGUSR1, handler);
  sigprocmask(SIG_BLOCK, &held, NULL);
  raise(SIGUSR1);
  before = seen = NOTHING_YET;
  runs = 0;
  if (sigsetjmp(back, 1) == 0) change_mask(SIG_UNBLOCK, &ONLY, (uint64_t *)&before);
  printf("%s ran %d times and was told %s, and then the program %s\n", what, (int)runs, told(seen), told(before));
}
int main(void) {
  lets_through("a handler that returns", look);
  lets_through("a handler that jumps out", jump);
  return 0;
}

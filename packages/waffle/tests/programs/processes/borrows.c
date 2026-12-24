/* A `vfork` child has the memory of its parent. It forks, and is killed while its parent still waits for it. */
#include "common.h"

enum { BLOCK = 300000, FRAME = 3000, OLD = 0x5a, OF_CHILD = 0x11, OF_FORKED = 0x22, LATER_MS = 300 };

#ifdef __wasi__
/* The library has no `vfork` yet, so this is what one does. */
enum { ENTER_VFORK = 6 | 0x400, LEAVE = 8 };
#define CALL(module, name) __attribute__((import_module(module), import_name(name)))
CALL("runtime_proc", "signal") extern int32_t proc_signal(int32_t signal, int32_t mode);
CALL("runtime_proc", "fork_reserve") extern int32_t proc_fork_reserve(void);
CALL("runtime_proc", "fork_resume") extern int32_t proc_fork_resume(void);
/* Both have their names from the library, whose `fork` uses them too. A program may have this import only once. */
CALL("wafflify", "suspend") extern int32_t __wafflify_suspend(int32_t arena, int32_t length);
extern unsigned char __waffle_fork_arena[1 << 16];

/* With its frame the parent has more on the stack than its child, which goes on without it. */
__attribute__((noinline)) static pid_t borrow(void) {
  volatile unsigned char frame[FRAME];
  for (int at = 0; at < FRAME; at++) frame[at] = OLD;
  proc_signal(0, ENTER_VFORK);
  int32_t result = proc_fork_reserve();
  if (result >= 0) {
    __wafflify_suspend((int32_t)(uintptr_t)__waffle_fork_arena, sizeof __waffle_fork_arena);
    result = proc_fork_resume();
  }
  proc_signal(0, LEAVE);
  for (int at = 0; at < FRAME; at++)
    if (frame[at] != OLD) _exit(FAULT);
  errno = result < 0 ? -result : 0;
  return result < 0 ? -1 : result;
}
#else
#define borrow vfork
#endif

static const char *how = "";
/* Neither is what the program begins with. */
static volatile int last = 7;
static unsigned char *volatile block;
/* The processes between the first one and the forked one. The nearest to that is the last. */
static volatile pid_t between[2];
static volatile int count;

static int is(const char *wanted) { return strcmp(how, wanted) == 0; }
static int bytes(int what) {
  int found = 0;
  for (int at = 0; at < BLOCK; at++) found += block[at] == what;
  return found;
}
static void compute(int ms) {
  struct timespec begin, now;
  clock_gettime(CLOCK_MONOTONIC, &begin);
  do {
    for (volatile int turn = 0; turn < 1000000; turn++) continue;
    clock_gettime(CLOCK_MONOTONIC, &now);
  } while ((now.tv_sec - begin.tv_sec) * 1000 + (now.tv_nsec - begin.tv_nsec) / MS_NS < ms);
}
/* What it changes is in a memory of its own. */
static void forked(char *self) {
  last = 3;
  memset(block, OF_FORKED, BLOCK);
  while (count > 0) send_to(between[--count], SIGKILL);
  if (is("waits")) rest(LATER_MS);
  if (is("computes")) compute(LATER_MS);
  if (is("becomes")) execl(path_of(self), self, "nothing", NULL);
  _exit(0);
}
static void wait_for_the_end(void) {
  for (;;) rest(PATIENCE_MS);
}

int main(int argc, char **argv) {
  if (argc > 1) how = argv[1];
  if (is("nothing")) return 0;
  begin();
  last = 0;
  block = malloc(BLOCK);
  memset(block, OLD, BLOCK);
  pid_t child = checked(borrow());
  if (child == 0) {
    last = 1;
    memset(block, OF_CHILD, BLOCK / 2);
    between[count++] = getpid();
    if (is("twice")) {
      if (checked(borrow()) > 0) wait_for_the_end();
      last = 2;
      between[count++] = getpid();
    }
    if (checked(fork()) == 0) forked(argv[0]);
    wait_for_the_end();
  }
  const char *end = end_of(child);
  printf("last %d, old %d, of the child %d, of the forked one %d, %s\n", last, bytes(OLD), bytes(OF_CHILD), bytes(OF_FORKED), end);
  return 0;
}

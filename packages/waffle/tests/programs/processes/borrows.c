/* A `vfork` child has the memory of its parent. It forks, and is killed while its parent still waits for it. */
#include "common.h"

enum { BLOCK = 300000, FRAME = 3000, OLD = 0x5a, OF_CHILD = 0x11, OF_FORKED = 0x22, LATER_MS = 300 };

#ifdef __wasi__
#include "../kernel-vfork.h"

/* With its frame the parent has more on the stack than its child, which goes on without it. */
__attribute__((noinline)) static pid_t borrow(void) {
  volatile unsigned char frame[FRAME];
  for (int at = 0; at < FRAME; at++) frame[at] = OLD;
  pid_t child = kernel_vfork();
  for (int at = 0; at < FRAME; at++)
    if (frame[at] != OLD) _exit(FAULT);
  return child;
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

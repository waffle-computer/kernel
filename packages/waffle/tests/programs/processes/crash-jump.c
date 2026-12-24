/* Jumps to a function that has returned. In WebAssembly that is an exception which nobody catches. */
#include <setjmp.h>
#include "common.h"
#include <signal.h>

static jmp_buf gone;
__attribute__((noinline)) static int mark(void) { return setjmp(gone); }

int main(void) {
  begin();
  no_core();
  if (mark() == 0) {
    puts("before");
    longjmp(gone, 1);
  }
  puts("after");
  return 0;
}

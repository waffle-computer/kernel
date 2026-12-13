#include <setjmp.h>

int round_trip(int value) {
  jmp_buf target;
  volatile int result = 0;
  if (!setjmp(target)) {
    result = value;
    longjmp(target, value);
  }
  return result;
}

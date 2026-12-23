/* A program that calls the kernel's imports itself, so there is no such program on Linux. */
#include <signal.h>
#ifdef __wasi__
#include "../../fixtures/raw-siginfo-guest.c"
#else
int main(void) { return 1; }
#endif

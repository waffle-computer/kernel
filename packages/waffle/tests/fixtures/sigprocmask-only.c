// Minimal sigprocmask-only guest for Wasm import-hygiene checks:
// must NOT pull runtime_proc.sigtimedwait, claim_signal, or __waffle_signal_dispatch.
#define _POSIX_C_SOURCE 200809L
#include <signal.h>
#include <stddef.h>

int main(void) {
  sigset_t set, old;
  if (sigemptyset(&set) != 0) return 1;
  if (sigaddset(&set, SIGUSR1) != 0) return 2;
  if (sigprocmask(SIG_BLOCK, &set, &old) != 0) return 3;
  if (sigprocmask(SIG_SETMASK, &old, NULL) != 0) return 4;
  return 0;
}

#include "common.h"

/* A number, also of a group, that nobody has: its owner has ended and has been waited for. */
static inline pid_t nobody(void) {
  pid_t pid = checked(fork());
  if (pid == 0) {
    setpgid(0, 0);
    _exit(0);
  }
  while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) continue;
  return pid;
}

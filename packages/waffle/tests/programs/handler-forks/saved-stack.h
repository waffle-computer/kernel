/* Programs that break their saved stack, and whether they end then. Comes after the `common.h` of a folder. */
#include "break-stack.h"

/* Whether everybody ends that `work` starts, and whoever does it. All of them have the other end of a pipe. */
static inline void say_whether_all_end(void (*work)(void)) {
  int held[2];
  pipe(held);
  pid_t child = fork();
  if (child < 0) give_up("fork");
  if (child == 0) {
    close(held[0]);
    work();
    _exit(0);
  }
  close(held[1]);
  puts(comes(held[0], PATIENCE_MS) ? "all have ended" : "somebody is left");
}

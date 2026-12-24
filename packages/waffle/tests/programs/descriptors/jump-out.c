/* A handler that jumps out of a read. The read is over, and it has taken nothing. */
#include "common.h"
#include <setjmp.h>
#include <signal.h>

static sigjmp_buf out;
static volatile sig_atomic_t is_reading;
static void jump(int signal) {
  if (is_reading) siglongjmp(out, 1);
}
int main(void) {
  int data[2], asks[2];
  begin();
  need(pipe(data), "pipe");
  need(pipe(asks), "pipe");
  signal(SIGUSR1, jump);
  pid_t parent = getpid(), child = checked(fork());
  if (child == 0) {
    close(asks[1]);
    while (!comes(asks[0], 2)) send_to(parent, SIGUSR1);
    _exit(0);
  }
  volatile int jumps = 0;
  if (sigsetjmp(out, 1) == 0) {
    is_reading = 1;
    hear(data[0]);
    puts("the read came back");
  } else {
    is_reading = 0;
    jumps++;
  }
  close(asks[1]);
  printf("%s, the handler left: %d\n", news_of(child, 0), jumps);
  write(data[1], "ab", 2);
  printf("the next reads get %c", hear(data[0]));
  printf("%c\n", hear(data[0]));
}

/* Signal handlers that jump out, as in a program that ends a call with an alarm, or a shell at its prompt. There can be any number. */
#include <setjmp.h>
#include <signal.h>
#include <stdio.h>
#include <unistd.h>
#include <sys/time.h>

static sigjmp_buf back;
static volatile sig_atomic_t runs;
static void jump(int signal) { siglongjmp(back, 1); }
static void count(int signal) { runs++; }
int main(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  signal(SIGUSR2, count);
  for (volatile int i = 0; i < 5000; i++) raise(SIGUSR2);
  printf("returned: %d\n", (int)runs);
  signal(SIGUSR1, jump);
  volatile int jumps = 0;
  while (jumps < 5000)
    if (sigsetjmp(back, 1) == 0) {
      raise(SIGUSR1);
      break;
    } else if (++jumps % 1000 == 0)
      printf("jumped: %d\n", jumps);
  signal(SIGALRM, jump);
  const struct itimerval soon = {{0, 0}, {0, 1000}};
  for (jumps = 0; jumps < 200;) {
    if (sigsetjmp(back, 1) != 0) {
      jumps++;
      continue;
    }
    setitimer(ITIMER_REAL, &soon, NULL);
    pause();
    puts("pause came back");
  }
  printf("left a pause: %d\n", jumps);
}

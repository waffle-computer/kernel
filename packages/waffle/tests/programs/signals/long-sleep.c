/* What is left of a sleep that would take longer than any clock counts. */
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/time.h>
#include <time.h>

/* Linux counts nanoseconds in 63 bits. These are a few years less than that, and the clock of a computer began later. */
static const int64_t NEARLY_ALL = 9000000000;

static void nothing(int signal) { (void)signal; }
static void sleeps(const char *what, int64_t seconds) {
  struct itimerval soon = {{0, 0}, {0, 20000}};
  struct timespec time = {seconds, 0}, left = {-1, -1};
  setitimer(ITIMER_REAL, &soon, NULL);
  const char *end = nanosleep(&time, &left) == 0 ? "it is over" : errno == EINTR ? "EINTR" : "another error";
  int64_t least = seconds < NEARLY_ALL ? seconds - 60 : NEARLY_ALL;
  int is_right = left.tv_sec >= least && left.tv_sec <= seconds && left.tv_nsec >= 0 && left.tv_nsec < 1000000000;
  printf("%s: %s, what is left is %s\n", what, end, is_right ? "right" : "wrong");
  if (!is_right) printf("%lld s, %ld ns\n", (long long)left.tv_sec, left.tv_nsec);
}

int main(void) {
  struct sigaction action = {.sa_handler = nothing};
  sigaction(SIGALRM, &action, NULL);
  sleeps("a hundred years", 100LL * 366 * 24 * 3600);
  sleeps("a thousand years", 1000LL * 366 * 24 * 3600);
  sleeps("the most seconds that there are", INT64_MAX);
  return 0;
}

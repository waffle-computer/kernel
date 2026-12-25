/* What a program hears about its own time of the processor, and about that of its children. */
#include "common.h"
#include <sys/resource.h>
#include <sys/times.h>

enum { WORK_MS = 150, SLEEP_MS = 600, CLOSE_MS = 60, SECOND_MS = 1000 };

static long ms_of(struct timeval time) { return time.tv_sec * SECOND_MS + time.tv_usec / 1000; }
static long on(clockid_t clock) {
  struct timespec now;
  must(clock_gettime(clock, &now), "clock_gettime");
  return now.tv_sec * SECOND_MS + now.tv_nsec / MS_NS;
}
static long told(int who) {
  struct rusage usage;
  must(getrusage(who, &usage), "getrusage");
  return ms_of(usage.ru_utime) + ms_of(usage.ru_stime);
}
static long ticks_ms(clock_t ticks) { return ticks * SECOND_MS / sysconf(_SC_CLK_TCK); }
/* The time of this process in each way that a program can ask for it. */
enum { WAYS = 5 };
static const char *const names[WAYS] = {"clock_gettime", "clock_getcpuclockid", "clock", "getrusage", "times"};
static void all(long ms[WAYS]) {
  clockid_t own;
  struct tms spent;
  must(clock_getcpuclockid(getpid(), &own) == 0 ? 0 : -1, "clock_getcpuclockid");
  times(&spent);
  ms[0] = on(CLOCK_PROCESS_CPUTIME_ID);
  ms[1] = on(own);
  ms[2] = (long)(clock() / (CLOCKS_PER_SEC / SECOND_MS));
  ms[3] = told(RUSAGE_SELF);
  ms[4] = ticks_ms(spent.tms_utime + spent.tms_stime);
}
static void work(void) {
  static volatile unsigned sum;
  long begun = on(CLOCK_THREAD_CPUTIME_ID);
  while (on(CLOCK_THREAD_CPUTIME_ID) - begun < WORK_MS)
    for (unsigned step = 0; step < 10000; step++) sum += step;
}

static void asleep(char **args) {
  (void)args;
  long before[WAYS], after[WAYS];
  all(before);
  rest(SLEEP_MS);
  all(after);
  for (int way = 0; way < WAYS; way++)
    printf("%s counts sleep: %s\n", names[way], after[way] - before[way] < SLEEP_MS / 2 ? "no" : "yes");
}
static void at_work(char **args) {
  (void)args;
  long before[WAYS], after[WAYS];
  all(before);
  work();
  all(after);
  for (int way = 0; way < WAYS; way++) {
    long more = after[way] - before[way];
    printf("%s counts work: %s\n", names[way], more >= WORK_MS - CLOSE_MS ? "yes" : "no");
    if (labs(after[way] - after[0]) > CLOSE_MS) printf("%ld ms, and the first way %ld ms\n", after[way], after[0]);
  }
}
static void children(char **args) {
  (void)args;
  struct tms spent;
  printf("before: %ld\n", told(RUSAGE_CHILDREN));
  pid_t child = checked(fork());
  if (child == 0) {
    work();
    printf("the child has none: %ld\n", told(RUSAGE_CHILDREN));
    _exit(0);
  }
  long own = told(RUSAGE_SELF);
  puts(end_of(child));
  long theirs = told(RUSAGE_CHILDREN);
  times(&spent);
  printf("getrusage tells it: %d\n", theirs >= WORK_MS - CLOSE_MS);
  printf("times tells the same: %d\n", labs(ticks_ms(spent.tms_cutime + spent.tms_cstime) - theirs) <= CLOSE_MS);
  printf("not as its own: %d\n", told(RUSAGE_SELF) - own < WORK_MS - CLOSE_MS);
}
/* The result of `times` goes on with the clock on the wall, in the same ticks. */
static void result(char **args) {
  (void)args;
  clock_t before = times(NULL);
  rest(SLEEP_MS);
  long passed = ticks_ms(times(NULL) - before);
  printf("times goes on with the clock: %s\n", passed >= SLEEP_MS - CLOSE_MS && passed <= PATIENCE_MS ? "yes" : "no");
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"asleep", asleep}, {"at-work", at_work}, {"children", children}, {"result", result}, {0}}, args);
}

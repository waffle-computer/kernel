/* What the clocks say and when timers end, for programs that run in different Workers. Usage: clock WHAT [ARGS]. */
#include "../terminals/test.h"
#include <sys/time.h>
#include <sys/timerfd.h>

#define NS_PER_S 1000000000LL
#define NS_PER_MS 1000000LL
#define UPTIME 0
#define SYSINFO_WORDS 16
#define MS_PER_TICK 10
/* Of `/proc/self/stat`. The second one is the program's name in brackets, which may have spaces. */
#define NAME_FIELD 2
#define START_FIELD 22

__attribute__((import_module("runtime_fs"), import_name("sysinfo"))) int host_sysinfo(uint32_t *out, int bytes);

#ifdef BEHIND_LANE
/* Only so that the kernel takes it for another program. */
__attribute__((export_name("behind_lane"))) void behind_lane(void) {}
#endif

static int64_t ns(clockid_t clock) {
  struct timespec t;
  clock_gettime(clock, &t);
  return t.tv_sec * NS_PER_S + t.tv_nsec;
}
static struct timespec spec(int64_t at) { return (struct timespec){at / NS_PER_S, at % NS_PER_S}; }

/* How long the system had run when this process began, in ms. */
static long began(void) {
  char line[1024] = "";
  FILE *file = fopen("/proc/self/stat", "r");
  if (file) fgets(line, sizeof line, file);
  char *field = strrchr(line, ')');
  for (int i = NAME_FIELD; field && i < START_FIELD; i++) field = strchr(field + 1, ' ');
  return field ? atol(field) * MS_PER_TICK : -1;
}
/* Both clocks in ns, how long the system has run by /proc in ms and by sysinfo in s, and when this process began. */
static int says(void) {
  double up = 0;
  FILE *file = fopen("/proc/uptime", "r");
  if (file) fscanf(file, "%lf", &up);
  uint32_t info[SYSINFO_WORDS] = {0};
  host_sysinfo(info, sizeof info);
  printf("%lld %lld %.0f %u %ld\n", (long long)ns(CLOCK_MONOTONIC), (long long)ns(CLOCK_REALTIME), up * 1000, info[UPTIME], began());
  return 0;
}
/* Tells the time to whoever reads, again and again. */
static int sends(int times) {
  for (int i = 0; i < times; i++) {
    int64_t sent = ns(CLOCK_MONOTONIC);
    if (write(1, &sent, sizeof sent) != sizeof sent) return 1;
    rest(1);
  }
  return 0;
}
/* The shortest way that a time took, in us. One that arrives before it was sent is negative. */
static int receives(void) {
  int64_t sent, least = INT64_MAX;
  while (read(0, &sent, sizeof sent) == sizeof sent) {
    int64_t took = ns(CLOCK_MONOTONIC) - sent;
    if (took < least) least = took;
  }
  printf("%lld\n", (long long)(least / 1000));
  return 0;
}
/* Sets a timer and becomes another program, which waits for it. */
static int sets(clockid_t clock, int flags, int ms, const char *program) {
  int fd = timerfd_create(clock, 0);
  int64_t due = ns(clock) + ms * NS_PER_MS;
  struct itimerspec when = {.it_value = spec(flags ? due : ms * NS_PER_MS)};
  if (fd < 0 || timerfd_settime(fd, flags, &when, 0) != 0) return 1;
  char number[16], moment[32], which[16];
  sprintf(number, "%d", fd);
  sprintf(moment, "%lld", (long long)due);
  sprintf(which, "%d", clock == CLOCK_MONOTONIC);
  execl(program, program, "ends", which, number, moment, (char *)0);
  return 1;
}
/* How long after its time the timer ended, in us. */
static int ends(clockid_t clock, int fd, int64_t due) {
  uint64_t times;
  if (read(fd, &times, sizeof times) != sizeof times) return 1;
  printf("%lld\n", (long long)((ns(clock) - due) / 1000));
  return 0;
}
/* How long after a moment of this clock the sleep until then ended, in us. */
static int sleeps(clockid_t clock, int ms) {
  int64_t due = ns(clock) + ms * NS_PER_MS;
  struct timespec when = spec(due);
  if (clock_nanosleep(clock, TIMER_ABSTIME, &when, 0) != 0) return 1;
  printf("%lld\n", (long long)((ns(clock) - due) / 1000));
  return 0;
}
/* What one look at each clock costs, in ns. */
static int costs(int times) {
  clockid_t clocks[] = {CLOCK_MONOTONIC, CLOCK_REALTIME};
  for (int i = 0; i < 2; i++) {
    int64_t began = ns(CLOCK_MONOTONIC);
    struct timespec t;
    for (int n = 0; n < times; n++) clock_gettime(clocks[i], &t);
    printf("%lld ", (long long)((ns(CLOCK_MONOTONIC) - began) / times));
  }
  return 0;
}
/* Sets its alarm and becomes another program, which does nothing until that. */
static int alarms(int ms, const char *program) {
  struct itimerval when = {.it_value = {ms / 1000, ms % 1000 * 1000}};
  if (setitimer(ITIMER_REAL, &when, 0) != 0) return 1;
  execl(program, program, "rests", (char *)0);
  return 1;
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "";
#define IS_ASKED(name, count) (!strcmp(what, name) && argc == (count))
  if (IS_ASKED("says", 2)) return says();
  if (IS_ASKED("sends", 3)) return sends(atoi(argv[2]));
  if (IS_ASKED("receives", 2)) return receives();
  if (IS_ASKED("sets", 6)) return sets(atoi(argv[2]) ? CLOCK_MONOTONIC : CLOCK_REALTIME, atoi(argv[3]) ? TFD_TIMER_ABSTIME : 0, atoi(argv[4]), argv[5]);
  if (IS_ASKED("ends", 5)) return ends(atoi(argv[2]) ? CLOCK_MONOTONIC : CLOCK_REALTIME, atoi(argv[3]), atoll(argv[4]));
  if (IS_ASKED("sleeps", 4)) return sleeps(atoi(argv[2]) ? CLOCK_MONOTONIC : CLOCK_REALTIME, atoi(argv[3]));
  if (IS_ASKED("costs", 3)) return costs(atoi(argv[2]));
  if (IS_ASKED("alarms", 4)) return alarms(atoi(argv[2]), argv[3]);
  if (IS_ASKED("rests", 2)) rest(60000);
  return 2;
}

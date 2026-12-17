// Differential Linux-parity fixture for the clocks a program reads through
// libc: CLOCK_MONOTONIC, CLOCK_BOOTTIME and CLOCK_REALTIME, their resolution,
// /proc/uptime and sleeps. Built
// natively and against Waffle's libc; both print libc-clock-parity.expected.
// Every line states a sign or a bound, never a duration.
#define _GNU_SOURCE
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "libc-fixture.h"

// /proc/uptime may differ from CLOCK_BOOTTIME by this many seconds.
enum { UPTIME_SLACK = 2, READINGS = 1000, SLEEP_NS = 20000000 };

static long long now_ns(clockid_t clock) {
  struct timespec value;
  check(clock_gettime(clock, &value) == 0, "clock_gettime");
  return (long long)value.tv_sec * 1000000000LL + value.tv_nsec;
}

static void check_readings(void) {
  int non_negative = 1, ordered = 1;
  long long previous = now_ns(CLOCK_MONOTONIC);
  for (int i = 0; i < READINGS; i++) {
    long long current = now_ns(CLOCK_MONOTONIC);
    non_negative &= current >= 0;
    ordered &= current >= previous;
    previous = current;
  }
  long long monotonic = now_ns(CLOCK_MONOTONIC);
  long long boottime = now_ns(CLOCK_BOOTTIME);
  const clockid_t clocks[] = {CLOCK_REALTIME, CLOCK_MONOTONIC, CLOCK_BOOTTIME};
  int resolved = 1;
  for (size_t i = 0; i < sizeof clocks / sizeof clocks[0]; i++) {
    struct timespec resolution;
    resolved &= clock_getres(clocks[i], &resolution) == 0 && resolution.tv_sec == 0 &&
                resolution.tv_nsec > 0;
  }
  say("monotonic: non-negative=%d never-decreases=%d boottime>=monotonic=%d resolution=%d\n",
      non_negative, ordered, boottime >= monotonic, resolved);
  // Wall time after 2020 and in step with itself.
  say("realtime: after-2020=%d\n", now_ns(CLOCK_REALTIME) > 1577836800LL * 1000000000LL);
}

static void check_uptime(void) {
  long long before = now_ns(CLOCK_BOOTTIME);
  FILE *file = fopen("/proc/uptime", "r");
  check(file != NULL, "open /proc/uptime");
  double uptime = -1, idle = -1;
  check(fscanf(file, "%lf %lf", &uptime, &idle) == 2 && fclose(file) == 0, "read uptime");
  long long after = now_ns(CLOCK_BOOTTIME);
  double low = (double)before / 1e9 - UPTIME_SLACK, high = (double)after / 1e9 + UPTIME_SLACK;
  say("uptime: agrees-with-boottime=%d idle-non-negative=%d\n", uptime >= low && uptime <= high,
      idle >= 0);
}

static void check_sleeps(void) {
  struct timespec request = {0, SLEEP_NS};
  long long start = now_ns(CLOCK_MONOTONIC);
  check(nanosleep(&request, NULL) == 0, "nanosleep");
  long long relative = now_ns(CLOCK_MONOTONIC) - start;
  struct timespec deadline;
  check(clock_gettime(CLOCK_MONOTONIC, &deadline) == 0, "deadline");
  long long target = (long long)deadline.tv_sec * 1000000000LL + deadline.tv_nsec + SLEEP_NS;
  deadline.tv_sec = (time_t)(target / 1000000000LL);
  deadline.tv_nsec = (long)(target % 1000000000LL);
  check(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &deadline, NULL) == 0, "absolute");
  long long woke = now_ns(CLOCK_MONOTONIC);
  struct timespec past = {0, 0};
  int past_result = clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &past, NULL);
  struct timespec invalid = {0, 1000000000L};
  int invalid_result = clock_nanosleep(CLOCK_MONOTONIC, 0, &invalid, NULL);
  say("sleep: relative-at-least=%d absolute-at-least=%d past=%d invalid-nsec=%s\n",
      relative >= SLEEP_NS, woke >= target, past_result,
      invalid_result == EINVAL ? "EINVAL" : "other");
}

int main(void) {
  check_readings();
  check_uptime();
  check_sleeps();
  return 0;
}

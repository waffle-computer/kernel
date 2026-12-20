// Differential Linux-parity fixture for the scheduling calls: the policy and
// priority a thread starts with, the bounds of each policy, the changes an
// unprivileged thread is refused, and thread attributes. Built natively and
// against Waffle's libc; both print libc-sched-parity.expected.
// The native run must be unprivileged, since root may take a real-time policy.
#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <sched.h>
#include <sys/resource.h>
#include <unistd.h>

#include "libc-fixture.h"

enum { UNKNOWN_POLICY = 99, STORED_PRIORITY = 7, UNTOUCHED = -9 };

static const struct {
  const char *name;
  int value;
} policies[] = {
    {"other", SCHED_OTHER}, {"fifo", SCHED_FIFO},         {"rr", SCHED_RR},
    {"batch", SCHED_BATCH}, {"idle", SCHED_IDLE},         {"deadline", SCHED_DEADLINE},
    {"unknown", UNKNOWN_POLICY}, {"negative", -1},
};

// SCHED_BATCH and SCHED_IDLE at priority 0 are left out: Linux grants them.
static const struct {
  const char *name;
  int policy, priority;
} changes[] = {
    {"other", SCHED_OTHER, 0},     {"other", SCHED_OTHER, 1},       {"other", SCHED_OTHER, -1},
    {"fifo", SCHED_FIFO, 0},       {"fifo", SCHED_FIFO, 1},         {"fifo", SCHED_FIFO, 99},
    {"fifo", SCHED_FIFO, 100},     {"rr", SCHED_RR, 0},             {"rr", SCHED_RR, 1},
    {"rr", SCHED_RR, 99},          {"rr", SCHED_RR, 100},           {"batch", SCHED_BATCH, 1},
    {"idle", SCHED_IDLE, 1},       {"deadline", SCHED_DEADLINE, 0}, {"unknown", UNKNOWN_POLICY, 0},
    {"negative", -1, 0},
    {"fifo|reset", SCHED_FIFO | SCHED_RESET_ON_FORK, 0},
    {"fifo|reset", SCHED_FIFO | SCHED_RESET_ON_FORK, 1},
};

static const char *error_name(int error) {
  switch (error) {
  case 0:
    return "ok";
  case EINVAL:
    return "EINVAL";
  case EPERM:
    return "EPERM";
  case ESRCH:
    return "ESRCH";
  default:
    return "other";
  }
}

// The error of a call that returns -1 and sets errno.
static const char *outcome(int result) { return error_name(result < 0 ? errno : 0); }

// Real-time limits would let this user raise its priority.
static void drop_limits(void) {
  const struct rlimit none = {0, 0};
  check(setrlimit(RLIMIT_RTPRIO, &none) == 0, "lower RLIMIT_RTPRIO");
  check(setrlimit(RLIMIT_NICE, &none) == 0, "lower RLIMIT_NICE");
}

static void report_current(const char *label) {
  struct sched_param process = {.sched_priority = UNTOUCHED}, thread = process;
  int policy = UNTOUCHED;
  check(sched_getparam(0, &process) == 0, "sched_getparam");
  check(pthread_getschedparam(pthread_self(), &policy, &thread) == 0, "pthread_getschedparam");
  say("%s: process=%d/%d thread=%d/%d\n", label, sched_getscheduler(0), process.sched_priority,
      policy, thread.sched_priority);
}

#ifdef __wasi__
// Linux lets an unprivileged caller increase its nice value. Waffle keeps it fixed.
static void check_nice(void) {
  check(getpriority(PRIO_PROCESS, 0) == 0, "initial nice");
  check(setpriority(PRIO_PROCESS, getpid(), 0) == 0, "keep nice");
  check(setpriority(PRIO_PROCESS, 0, -1) == -1 && errno == EACCES, "raise priority");
  check(setpriority(PRIO_PROCESS, 0, 1) == -1 && errno == EPERM, "lower priority");
  check(getpriority(PRIO_PROCESS, gettid()) == 0, "unchanged nice");
  check(getpriority(PRIO_PROCESS, INT_MAX) == -1 && errno == ESRCH, "missing process");
}
#endif

static void report_bounds(void) {
  for (size_t i = 0; i < sizeof policies / sizeof *policies; i++) {
    int low = sched_get_priority_min(policies[i].value);
    const char *low_error = outcome(low);
    int high = sched_get_priority_max(policies[i].value);
    say("bounds %s: %d..%d %s %s\n", policies[i].name, low, high, low_error, outcome(high));
  }
}

static void report_changes(void) {
  for (size_t i = 0; i < sizeof changes / sizeof *changes; i++) {
    const struct sched_param param = {.sched_priority = changes[i].priority};
    const char *process = outcome(sched_setscheduler(0, changes[i].policy, &param));
    int thread = pthread_setschedparam(pthread_self(), changes[i].policy, &param);
    say("set %s/%d: process=%s thread=%s\n", changes[i].name, changes[i].priority, process,
        error_name(thread));
  }
  for (int priority = -1; priority <= 1; priority++) {
    const struct sched_param param = {.sched_priority = priority};
    const char *process = outcome(sched_setparam(0, &param));
    say("priority %d: process=%s thread=%s\n", priority, process,
        error_name(pthread_setschedprio(pthread_self(), priority)));
  }
}

// A missing process is reported before a policy that does not exist.
static void report_processes(void) {
  struct sched_param param = {.sched_priority = 0};
  const pid_t named[] = {getpid(), gettid(), -1, INT_MAX};
  const char *names[] = {"own pid", "own tid", "negative pid", "missing pid"};
  for (size_t i = 0; i < sizeof named / sizeof *named; i++) {
    const char *policy = outcome(sched_getscheduler(named[i]));
    const char *get = outcome(sched_getparam(named[i], &param));
    const char *set = outcome(sched_setscheduler(named[i], SCHED_OTHER, &param));
    say("%s: policy=%s get=%s set=%s\n", names[i], policy, get, set);
  }
  say("missing pid, unknown policy: %s\n",
      outcome(sched_setscheduler(INT_MAX, UNKNOWN_POLICY, &param)));
  struct sched_param *volatile absent = NULL;
  const char *get = outcome(sched_getparam(0, absent));
  say("null parameters: get=%s set=%s\n", get, outcome(sched_setscheduler(0, SCHED_OTHER, absent)));
}

static void report_attributes(const char *label, const pthread_attr_t *attr) {
  int inherit = UNTOUCHED, policy = UNTOUCHED;
  struct sched_param param = {.sched_priority = UNTOUCHED};
  check(pthread_attr_getinheritsched(attr, &inherit) == 0, "get inheritsched");
  check(pthread_attr_getschedpolicy(attr, &policy) == 0, "get schedpolicy");
  check(pthread_attr_getschedparam(attr, &param) == 0, "get schedparam");
  say("attributes %s: explicit=%d %d/%d\n", label, inherit == PTHREAD_EXPLICIT_SCHED, policy,
      param.sched_priority);
}

static void check_attributes(void) {
  pthread_attr_t attr;
  const struct sched_param param = {.sched_priority = STORED_PRIORITY};
  check(pthread_attr_init(&attr) == 0, "attr init");
  report_attributes("initial", &attr);
  check(pthread_attr_setinheritsched(&attr, PTHREAD_EXPLICIT_SCHED) == 0, "set inheritsched");
  check(pthread_attr_setschedpolicy(&attr, SCHED_RR) == 0, "set schedpolicy");
  check(pthread_attr_setschedparam(&attr, &param) == 0, "set schedparam");
  report_attributes("stored", &attr);
  say("attributes unknown inherit: %s\n", error_name(pthread_attr_setinheritsched(&attr, 2)));
  check(pthread_attr_destroy(&attr) == 0, "attr destroy");
}

int main(void) {
  drop_limits();
#ifdef __wasi__
  check_nice();
#endif
  report_current("initial");
  report_bounds();
  report_changes();
  report_current("after changes");
  report_processes();
  check_attributes();
  return 0;
}

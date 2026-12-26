/*
 * A stop in the middle of a wait doesn't end it. After SIGCONT it goes on. The child reports each result over a pipe,
 * so that the parent sees when it comes, and only the parent prints.
 */
#include "common.h"
#include <signal.h>

enum { SLEEP_MS = 100, LONG_SLEEP_MS = 800, TRIES = 20, ROUNDS = 3 };
static int sleep_ms;
struct result {
  long value;
  int error;
};
static int line[2], results[2];
static void tell_result(long value) {
  struct result result = {value, value < 0 ? errno : 0};
  write(results[1], &result, sizeof result);
}
static long in_read(void) {
  char byte;
  return read(line[0], &byte, 1);
}
static long in_poll(void) {
  struct pollfd wait = {line[0], POLLIN, 0};
  return poll(&wait, 1, PATIENCE_MS);
}
static pid_t grandchild;
static long in_waitpid(void) {
  int status;
  return waitpid(grandchild, &status, 0) == grandchild ? WEXITSTATUS(status) : -1;
}
static void start_grandchild(void) {
  grandchild = checked(fork());
  if (grandchild != 0) return;
  hear(line[0]);
  _exit(3);
}
static long in_sleep(void) {
  struct timespec time = {0, sleep_ms * MS_NS};
  return nanosleep(&time, NULL);
}

static const struct {
  const char *name;
  long (*wait)(void);
  void (*prepare)(void);
  /* It ends by itself, not by a byte. */
  int is_timed;
} waits[] = {
    {"read", in_read, NULL, 0},
    {"poll", in_poll, NULL, 0},
    {"waitpid", in_waitpid, start_grandchild, 0},
    {"nanosleep", in_sleep, NULL, 1},
};

static void finish(pid_t child) {
  /* It is stopped or waits, and nobody has waited for it. */
  send_to(child, SIGKILL);
  waitpid(child, NULL, 0);
  close(line[1]);
  close(results[0]);
}
static struct result result_of(int ms) {
  struct result result = {-1, ETIMEDOUT};
  if (comes(results[0], ms)) read(results[0], &result, sizeof result);
  return result;
}
/*
 * What it waits for comes while it is stopped, or after it went on. False when the wait was over before the stop came.
 * That says nothing about stops, so it has to be tried again.
 */
static int check(int at, int is_early, char *text, size_t size) {
  char ready;
  pipe(line);
  pipe(results);
  int says[2];
  pipe(says);
  pid_t child = checked(fork());
  if (child == 0) {
    setpgid(0, 0);
    close(line[1]);
    if (waits[at].prepare) waits[at].prepare();
    tell(says[1], 'r');
    tell_result(waits[at].wait());
    for (;;) pause();
  }
  close(line[0]);
  close(results[1]);
  close(says[1]);
  ready = hear(says[0]);
  close(says[0]);
  if (ready != 'r') give_up("the child isn't ready");
  rest(AT_REST_MS);
  send_to(child, SIGSTOP);
  const char *stop = stop_of(child);
  if (comes(results[0], 0)) {
    finish(child);
    return 0;
  }
  if (is_early && !waits[at].is_timed) tell(line[1], 'x');
  int speaks = is_early && comes(results[0], sleep_ms + AT_REST_MS);
  send_to(child, SIGCONT);
  if (!is_early && !waits[at].is_timed) {
    speaks = comes(results[0], AT_REST_MS);
    tell(line[1], 'x');
  }
  struct result result = result_of(PATIENCE_MS);
  snprintf(text, size, "%s %s: %s, too early %d, %ld%s", waits[at].name,
           is_early ? "is ready while it is stopped" : "goes on after it", stop, speaks, result.value,
           result.value < 0 ? error_name(result.error) : "");
  finish(child);
  return 1;
}

static void try(int at, int is_early, char *text, size_t size) {
  sleep_ms = SLEEP_MS;
  for (int tries = 0; tries < TRIES; tries++) {
    if (check(at, is_early, text, size)) return;
    /* A busy parent can miss the whole sleep. Give it a longer window to stop the next child. */
    if (waits[at].is_timed && sleep_ms < LONG_SLEEP_MS) sleep_ms *= 2;
  }
  snprintf(text, size, "%s was always over before the stop", waits[at].name);
}
/* Each round gives the same, or it is printed too. */
static void rounds(int at, int is_early) {
  char first[128], text[128];
  try(at, is_early, first, sizeof first);
  puts(first);
  for (int round = 1; round < ROUNDS; round++) {
    try(at, is_early, text, sizeof text);
    if (strcmp(text, first) != 0) printf("but once %s\n", text);
  }
}

int main(void) {
  begin();
  for (int at = 0; at < 4; at++) {
    rounds(at, 1);
    rounds(at, 0);
  }
  return 0;
}

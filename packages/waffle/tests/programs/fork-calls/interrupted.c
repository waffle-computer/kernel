/* Somebody else kills or stops a program while it has one child after the other, and one of its threads computes. */
#include "common.h"
#include <pthread.h>
#include <signal.h>

enum { ROUNDS = 25, STEP_US = 300, STARTS = 60 };
static int line[2];

static int speaks(void *unused) {
  (void)unused;
  tell(line[1], 'c');
  return RIGHT;
}
static int starts_forever(void *unused) {
  (void)unused;
  close(line[0]);
  not_forever();
  begin_to_compute();
  for (;;)
    if (!is_right(child_of(speaks, NULL))) return FAULT;
}
static int starts_some(void *unused) {
  (void)unused;
  close(line[0]);
  begin_to_compute();
  for (int at = 0; at < STARTS; at++)
    if (!is_right(child_of(speaks, NULL))) return FAULT;
  return RIGHT;
}
/* A bit later in each round. */
static void rest_in(int round) {
  struct timespec time = {0, round * STEP_US * 1000};
  nanosleep(&time, NULL);
}
/* How many children have spoken until all of them, and their parent, are gone. */
static int spoken(void) {
  int count = 0;
  while (hear(line[0]) == 'c') count++;
  close(line[0]);
  return count;
}

static void killed(char **args) {
  (void)args;
  int right = 0;
  for (int round = 0; round < ROUNDS; round++) {
    two_ends(line);
    pid_t parent = child_of(starts_forever, NULL);
    close(line[1]);
    expect(line[0], 'c');
    rest_in(round);
    send_to(parent, SIGKILL);
    right += strcmp(end_of(parent), "ended by 9") == 0;
    spoken();
  }
  int status;
  printf("%d of %d are killed, all of theirs end, and there is %s\n", right, ROUNDS, answer(waitpid(-1, &status, 0)));
}
static void stopped(char **args) {
  (void)args;
  two_ends(line);
  pid_t parent = child_of(starts_some, NULL);
  close(line[1]);
  expect(line[0], 'c');
  int stops = 0, status = 0;
  for (int round = 0; round < ROUNDS; round++) {
    rest_in(round % 5);
    send_to(parent, SIGSTOP);
    must(waitpid(parent, &status, WUNTRACED), "waitpid");
    if (!WIFSTOPPED(status)) break;
    stops++;
    send_to(parent, SIGCONT);
  }
  if (WIFSTOPPED(status)) must(waitpid(parent, &status, 0), "waitpid");
  printf("it was stopped: %d, all others spoke: %d, it %s\n", stops > 0, spoken() == STARTS - 1, outcome(status));
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"killed", killed}, {"stopped", stopped}, {0}}, args);
}

/*
 * A stopped program does nothing that others can see until it goes on, whatever it was doing when the signal came. Its
 * parent learns of the stop only when that is so.
 */
#include "other-half.h"

enum { ROUNDS = 20, STATUS = 7, NOT_HANDLED = 8 };
/* Where the other half reads and writes. */
enum { ITS_INPUT = 10, ITS_OUTPUT = 11 };
#define TICKS "ticks"

/* The other half. */
static void stop_itself(const char *how) {
  if (!strcmp(how, "raise")) raise(SIGSTOP);
  else kill(getpid(), SIGSTOP);
}
static void tick_for_ever(void) {
  int fd = open(TICKS, O_RDWR);
  for (int tick = 1;; tick++) {
    for (volatile int i = 0; i < 1000; i++) {}
    pwrite(fd, &tick, sizeof tick, 0);
  }
}
static int play(const char *role, const char *word) {
  char byte = 'r';
  if (!strcmp(role, "leaves")) {
    stop_itself(word);
    _exit(STATUS);
  }
  if (!strcmp(role, "handles")) {
    handle(SIGCONT, count, 0);
    stop_itself(word);
    _exit(handled == 1 ? STATUS : NOT_HANDLED);
  }
  if (!strcmp(role, "ticks")) tick_for_ever();
  write(ITS_OUTPUT, &byte, 1);
  if (!strcmp(role, "reads")) read(ITS_INPUT, &byte, 1);
  else rest(atoi(word));
  write(ITS_OUTPUT, &byte, 1);
  return STATUS;
}

/* Whether the news of `pid` is that it has stopped. */
static int has_stopped(pid_t pid) {
  int status = 0;
  return waitpid(pid, &status, WUNTRACED) == pid && WIFSTOPPED(status);
}
static int stop_it(pid_t pid) {
  kill(pid, SIGSTOP);
  return has_stopped(pid);
}
static int is_there_input(int fd, int ms) {
  struct pollfd entry = {.fd = fd, .events = POLLIN};
  return poll(&entry, 1, ms);
}
static void stops_itself(const char *role, const char *how) {
  int stopped = 0, went_on = 0;
  for (int round = 0; round < ROUNDS; round++) {
    int status = 0;
    pid_t other = start(role, how);
    if (!has_stopped(other)) continue;
    stopped++;
    kill(other, SIGCONT);
    waitpid(other, &status, 0);
    went_on += WIFEXITED(status) && WEXITSTATUS(status) == STATUS;
  }
  printf("%s after %s: stopped %d, went on %d of %d\n", role, how, stopped, went_on, ROUNDS);
}
static int tick_of(int fd) {
  int tick = 0;
  pread(fd, &tick, sizeof tick, 0);
  return tick;
}
/* The number in the file changes for as long as it runs. */
static void stops_while_it_computes(void) {
  int fd = open(TICKS, O_RDWR | O_CREAT | O_CLOEXEC, 0600), still = 0, moved = 0;
  pid_t other = start("ticks", "");
  for (int round = 0; round < ROUNDS; round++) {
    int before = tick_of(fd);
    while (tick_of(fd) == before) rest(1);
    moved++;
    if (!stop_it(other)) break;
    int stopped_at = tick_of(fd);
    rest(5);
    still += tick_of(fd) == stopped_at;
    kill(other, SIGCONT);
  }
  printf("it computes: moved %d, stood still %d of %d\n", moved, still, ROUNDS);
  printf("one more stop: %d\n", stop_it(other));
  kill(other, SIGTERM);
  rest(A_WHILE);
  printf("SIGTERM has to wait: %d\n", waitpid(other, NULL, WNOHANG) == 0);
  kill(other, SIGCONT);
  ended(other);
  close(fd);
  unlink(TICKS);
}
/* What it waits for comes while it is stopped. */
static void stops_while_it_waits(const char *role, const char *word) {
  int input[2], output[2];
  char byte;
  if (pipe(input) || pipe(output)) exit(1);
  dup2(input[0], ITS_INPUT);
  dup2(output[1], ITS_OUTPUT);
  pid_t other = start(role, word);
  read(output[0], &byte, 1);
  rest(A_WHILE / 2);
  printf("it %s: stopped %d", role, stop_it(other));
  write(input[1], "x", 1);
  printf(", said something %d", is_there_input(output[0], 3 * A_WHILE));
  kill(other, SIGCONT);
  printf(", then %d\n", is_there_input(output[0], -1));
  ended(other);
  for (int i = 0; i < 2; i++) close(input[i]), close(output[i]);
}
static void is_killed(void) {
  pid_t other = start("leaves", "raise");
  printf("stopped: %d\n", has_stopped(other));
  kill(other, SIGKILL);
  ended(other);
}
/* Stops a command that computes for ever once it has said something, and need not make any call then. */
static int hold(char **command) {
  int output[2];
  char byte;
  pid_t other;
  posix_spawn_file_actions_t actions;
  if (pipe(output)) return 1;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, output[1], 1);
  if (posix_spawnp(&other, command[0], &actions, NULL, command, environ)) return 1;
  read(output[0], &byte, 1);
  rest(A_WHILE);
  printf("stopped: %d\n", stop_it(other));
  fflush(stdout);
  kill(other, SIGKILL);
  ended(other);
  return 0;
}

int main(int count, char **arguments) {
  self = arguments[0];
  if (count > 2 && !strcmp(arguments[1], "hold")) return hold(arguments + 2);
  if (count == 3) return play(arguments[1], arguments[2]);
  setvbuf(stdout, NULL, _IOLBF, 0);
  enter_folder();
  stops_itself("leaves", "raise");
  stops_itself("leaves", "kill");
  stops_itself("handles", "raise");
  stops_itself("handles", "kill");
  stops_while_it_computes();
  stops_while_it_waits("reads", "");
  stops_while_it_waits("sleeps", "90");
  is_killed();
  leave_folder();
  return 0;
}

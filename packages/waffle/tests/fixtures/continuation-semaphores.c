// Named semaphores across fork, compared with Linux. The child uses the parent's pointers, and its
// closes, exit, exec or death change nothing the parent has open.
#define _GNU_SOURCE
#include <fcntl.h>
#include <semaphore.h>
#include <signal.h>
#include <string.h>
#include <sys/wait.h>
#include "libc-fixture.h"

#define NAME_BYTES 64
#define ROUNDS 100
#define TAKERS 4
#define UNITS 250
#define DESCRIPTORS 64
#define SETTLE_US 20000
#define POLL_US 1000
#define AFTER_EXEC "after-exec"

static char unit_name[NAME_BYTES], ready_name[NAME_BYTES];
static sem_t *unit, *ready;

static sem_t *create(const char *name, unsigned value) {
  sem_t *sem = sem_open(name, O_CREAT | O_EXCL, 0600, value);
  check(sem != SEM_FAILED, "create a semaphore");
  return sem;
}

static sem_t *reopen(const char *name) {
  sem_t *sem = sem_open(name, 0);
  check(sem != SEM_FAILED, "open a semaphore");
  return sem;
}

static int value_of(sem_t *sem) {
  int value;
  check(sem_getvalue(sem, &value) == 0, "read a value");
  return value;
}

static void take(sem_t *sem) { check(sem_wait(sem) == 0, "take a unit"); }
static void give(sem_t *sem) { check(sem_post(sem) == 0, "give a unit"); }

// Children run as bodies that return, so none of them reaches the parent's code.
static pid_t start(void (*body)(void)) {
  pid_t pid = fork();
  check(pid >= 0, "fork");
  if (pid) return pid;
  body();
  _exit(0);
}

static int reap(pid_t pid, int options) {
  int status;
  check(waitpid(pid, &status, options) == pid, "wait for a child");
  return status;
}

static void expect_success(pid_t pid) {
  int status = reap(pid, 0);
  check(WIFEXITED(status) && WEXITSTATUS(status) == 0, "a child failed");
}

static void answer(void) {
  for (int round = 0; round < ROUNDS; round++) {
    take(unit);
    give(ready);
  }
}

static void ping_pong(void) {
  pid_t child = start(answer);
  for (int round = 0; round < ROUNDS; round++) {
    give(unit);
    take(ready);
  }
  expect_success(child);
}

static void close_both(void) {
  check(reopen(unit_name) == unit, "one address for one semaphore");
  check(sem_close(unit) == 0, "close one reference");
  give(unit);
  check(sem_close(unit) == 0 && sem_close(ready) == 0, "close the rest");
}

static void closed_by_child(void) {
  expect_success(start(close_both));
  give(ready);
  take(ready);
  take(unit);
}

static void close_descriptors(void) {
  for (int fd = 0; fd < DESCRIPTORS; fd++) close(fd);
  take(unit);
  give(ready);
}

static void without_descriptors(void) {
  pid_t child = start(close_descriptors);
  give(unit);
  take(ready);
  expect_success(child);
}

static void replace_name(void) {
  check(sem_open(unit_name, 0) == SEM_FAILED && errno == ENOENT, "the name is gone");
  sem_t *next = create(unit_name, 3);
  check(next != unit, "a new semaphore has its own address");
  give(next);
  give(unit);
}

static void unlinked(void) {
  check(sem_unlink(unit_name) == 0, "unlink");
  expect_success(start(replace_name));
  sem_t *next = reopen(unit_name);
  say("new name has %d, old semaphore %d\n", value_of(next), value_of(unit));
  take(unit);
  check(sem_close(unit) == 0, "close the old semaphore");
  unit = next;
  while (value_of(unit)) take(unit);
}

static char other_name[NAME_BYTES];

static void open_other(void) { give(create(other_name, 4)); }

// Parent and child open different semaphores after the fork, each as its third.
static void separate_tables(void) {
  pid_t child = start(open_other);
  snprintf(other_name, sizeof other_name, "/waffle-fork-mine-%d", (int)getpid());
  sem_t *mine = create(other_name, 0);
  expect_success(child);
  check(sem_unlink(other_name) == 0, "unlink mine");
  snprintf(other_name, sizeof other_name, "/waffle-fork-other-%d", (int)getpid());
  sem_t *other = reopen(other_name);
  say("mine has %d, the child's %d\n", value_of(mine), value_of(other));
  check(sem_unlink(other_name) == 0, "unlink the child's");
  check(sem_close(mine) == 0 && sem_close(other) == 0, "close both");
}

static void wait_for_unit(void) {
  give(ready);
  take(unit);
}

static pid_t start_waiter(void) {
  pid_t child = start(wait_for_unit);
  take(ready);
  usleep(SETTLE_US);
  return child;
}

static void kill_child(pid_t child) {
  check(kill(child, SIGKILL) == 0, "kill");
  int status = reap(child, 0);
  check(WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL, "killed");
}

static void killed_waiter(void) {
  kill_child(start_waiter());
  give(unit);
  say("a killed waiter leaves %d\n", value_of(unit));
  take(unit);
}

static void hold_unit(void) {
  take(unit);
  give(ready);
  for (;;) pause();
}

static void killed_holder(void) {
  give(unit);
  pid_t child = start(hold_unit);
  take(ready);
  kill_child(child);
  say("a killed holder leaves %d\n", value_of(unit));
}

static void stopped_waiter(void) {
  pid_t child = start_waiter();
  check(kill(child, SIGSTOP) == 0, "stop");
  check(WIFSTOPPED(reap(child, WUNTRACED)), "stopped");
  give(unit);
  usleep(SETTLE_US);
  say("a stopped waiter leaves %d", value_of(unit));
  check(kill(child, SIGCONT) == 0, "continue");
  expect_success(child);
  say(", continued %d\n", value_of(unit));
}

static void on_signal(int signal) { (void)signal; }

static void wait_for_signal(void) {
  struct sigaction action = {.sa_handler = on_signal};
  check(sigaction(SIGUSR1, &action, NULL) == 0, "sigaction");
  give(ready);
  check(sem_wait(unit) == -1 && errno == EINTR, "a handler ends the wait");
}

// A handler that runs before the wait begins does not end it, so this sends until one does.
static void interrupted_waiter(void) {
  pid_t child = start(wait_for_signal);
  take(ready);
  int status;
  pid_t ended;
  while (!(ended = waitpid(child, &status, WNOHANG))) {
    kill(child, SIGUSR1);
    usleep(POLL_US);
  }
  check(ended == child && WIFEXITED(status) && WEXITSTATUS(status) == 0, "interrupted child");
}

static void take_share(void) {
  for (int taken = 0; taken < UNITS; taken++) {
    take(unit);
    give(ready);
  }
}

static void contended(void) {
  pid_t children[TAKERS];
  for (int i = 0; i < TAKERS; i++) children[i] = start(take_share);
  for (int given = 0; given < TAKERS * UNITS; given++) give(unit);
  for (int i = 0; i < TAKERS; i++) expect_success(children[i]);
  say("gave %d, taken %d, left %d\n", TAKERS * UNITS, value_of(ready), value_of(unit));
  while (value_of(ready)) take(ready);
}

static void give_late(void) {
  usleep(SETTLE_US);
  give(unit);
}

static void leave_grandchild(void) { start(give_late); }

static void grandchild(void) {
  expect_success(start(leave_grandchild));
  take(unit);
}

static char *program;

static void replace_image(void) {
  char *args[] = {program, AFTER_EXEC, unit_name, ready_name, NULL};
  execv(program, args);
  check(0, "exec");
}

static int after_exec(char **names) {
  take(reopen(names[0]));
  give(reopen(names[1]));
  return 0;
}

static void pass_on(void) {
  take(unit);
  give(unit);
}

static void pass_on_and_close(void) {
  pass_on();
  check(sem_close(unit) == 0, "close in a child");
}

static void pass_on_and_exec(void) {
  pass_on();
  char *args[] = {program, AFTER_EXEC, NULL};
  execv(program, args);
  check(0, "exec");
}

// The semaphore lasts until the last child closes it, exits or replaces its image.
static void outlives_creator(void) {
  pid_t children[] = {start(pass_on), start(pass_on_and_close), start(pass_on_and_exec)};
  check(sem_unlink(unit_name) == 0, "unlink");
  give(unit);
  check(sem_close(unit) == 0, "close");
  for (size_t i = 0; i < sizeof children / sizeof *children; i++) expect_success(children[i]);
  unit = create(unit_name, 0);
}

static void execed(void) {
  pid_t child = start(replace_image);
  give(unit);
  take(ready);
  expect_success(child);
}

int main(int argc, char **argv) {
  static const struct {
    const char *name;
    void (*run)(void);
  } cases[] = {
      {"ping-pong", ping_pong},
      {"closed by the child", closed_by_child},
      {"child without descriptors", without_descriptors},
      {"unlinked before the fork", unlinked},
      {"opened after the fork", separate_tables},
      {"killed waiter", killed_waiter},
      {"killed holder", killed_holder},
      {"stopped waiter", stopped_waiter},
      {"interrupted waiter", interrupted_waiter},
      {"contended", contended},
      {"grandchild", grandchild},
      {"exec", execed},
      {"outlives its creator", outlives_creator},
  };
  program = argv[0];
  if (argc > 1 && !strcmp(argv[1], AFTER_EXEC)) return argc == 4 ? after_exec(argv + 2) : 0;
  snprintf(unit_name, sizeof unit_name, "/waffle-fork-unit-%d", (int)getpid());
  snprintf(ready_name, sizeof ready_name, "/waffle-fork-ready-%d", (int)getpid());
  snprintf(other_name, sizeof other_name, "/waffle-fork-other-%d", (int)getpid());
  unit = create(unit_name, 0);
  ready = create(ready_name, 0);
  for (size_t i = 0; i < sizeof cases / sizeof *cases; i++) {
    cases[i].run();
    say("%s: left %d %d\n", cases[i].name, value_of(unit), value_of(ready));
  }
  check(sem_close(unit) == 0 && sem_close(ready) == 0, "close");
  check(sem_unlink(unit_name) == 0 && sem_unlink(ready_name) == 0, "unlink");
  return 0;
}

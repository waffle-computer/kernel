#define _GNU_SOURCE
#include "fixture.h"
#include "futex.h"
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <sys/wait.h>
#include <time.h>

// CPU time, compared with Linux. The checks hold on a busy machine: a program that computes uses at
// least what its own clock said it would, and one that waits uses less than the time it waited or the
// time another one computed. On Linux a program that spins for a while of real time can get the CPU
// for only a little of it, so there the checks only need the time to be charged at all.

enum { ms = 1000000, pause_ms = 400, work_ms = 200, idle_ms = work_ms };

typedef struct {
  int pid, code, status;
  uint64_t used;
} Waited;

#ifdef __wasi__
// The pinned libc reports elapsed time, so the program reads the clocks and the usage directly.
#include <wasi/api.h>
enum { process_clock = 2, thread_clock = 3 };
enum { by_pid = 1 };
enum { no_hang = 1, stopped = 2, exited = 4, continued = 8, no_wait = 0x01000000 };
enum { usage = 0x02000000 };
/** The least CPU time of a thread, and of a child, that spun for `pause_ms` of real time. */
enum { spun_thread_ms = pause_ms / 4, spun_child_ms = pause_ms / 8 };
__attribute__((import_module("runtime_proc"), import_name("children_cpu_time"))) int
children_cpu_time(uint64_t *out);
__attribute__((import_module("runtime_proc"), import_name("waitid"))) int
wait_with_usage(int type, int id, int options, void *out);

static uint64_t read_clock(int clock) {
  __wasi_timestamp_t now;
  REQUIRE(__wasi_clock_time_get(clock, 1, &now) == 0);
  return now;
}
static uint64_t children_time(void) {
  uint64_t used;
  REQUIRE(children_cpu_time(&used) == 0);
  return used;
}
static int collect(int type, int id, int options, Waited *result) {
  struct { int pid, code, status, uid, signal, padding; uint64_t used; } out;
  _Static_assert(sizeof out == 32, "WUSAGE result");
  if (wait_with_usage(type, id, options | usage, &out) < 0) return -1;
  *result = (Waited){out.pid, out.code, out.status, out.used};
  return 0;
}
#else
#include <sys/resource.h>
#include <sys/syscall.h>
enum { process_clock = CLOCK_PROCESS_CPUTIME_ID, thread_clock = CLOCK_THREAD_CPUTIME_ID };
enum { by_pid = P_PID };
enum { no_hang = WNOHANG, stopped = WSTOPPED, exited = WEXITED, continued = WCONTINUED };
enum { no_wait = WNOWAIT };
enum { spun_thread_ms = 1, spun_child_ms = 1 };

static uint64_t usage_ns(struct rusage *usage) {
  return (usage->ru_utime.tv_sec + usage->ru_stime.tv_sec) * 1000000000ull +
         (usage->ru_utime.tv_usec + usage->ru_stime.tv_usec) * 1000ull;
}
static uint64_t read_clock(int clock) {
  struct timespec now;
  REQUIRE(clock_gettime(clock, &now) == 0);
  return now.tv_sec * 1000000000ull + now.tv_nsec;
}
static uint64_t children_time(void) {
  struct rusage used;
  REQUIRE(getrusage(RUSAGE_CHILDREN, &used) == 0);
  return usage_ns(&used);
}
static int collect(int type, int id, int options, Waited *result) {
  siginfo_t info = {0};
  struct rusage used = {0};
  if (syscall(SYS_waitid, type, id, &info, options, &used) < 0) return -1;
  *result = (Waited){info.si_pid, info.si_code, info.si_status, usage_ns(&used)};
  return 0;
}
#endif

extern char **environ;
static char *program;

static uint64_t process_time(void) { return read_clock(process_clock); }
static uint64_t thread_time(void) { return read_clock(thread_clock); }
static uint64_t wall_time(void) {
  struct timespec now;
  REQUIRE(clock_gettime(CLOCK_MONOTONIC, &now) == 0);
  return now.tv_sec * 1000000000ull + now.tv_nsec;
}

static void show(const char *what, int ok, uint64_t used) {
  if (ok) {
    say("%s\n", what);
    return;
  }
  say("FAILED: %s: used %llu us\n", what, (unsigned long long)used / 1000);
  _exit(1);
}
static void at_least(const char *what, uint64_t used, uint64_t wanted_ms) {
  show(what, used >= wanted_ms * ms, used);
}
static void below(const char *what, uint64_t used, uint64_t limit_ms) {
  show(what, used < limit_ms * ms, used);
}

static void rest(int milliseconds) {
  struct timespec left = {milliseconds / 1000, milliseconds % 1000 * ms};
  while (nanosleep(&left, &left)) REQUIRE(errno == EINTR);
}
/** Compute until this thread has used `milliseconds` of CPU time. */
static void compute(int milliseconds) {
  uint64_t end = thread_time() + (uint64_t)milliseconds * ms;
  while (thread_time() < end) {}
}
/** Compute for `milliseconds` of real time without reading a CPU clock. */
static void spin(int milliseconds) {
  uint64_t end = wall_time() + (uint64_t)milliseconds * ms;
  while (wall_time() < end) {}
}
/** Make futex waits that cannot sleep for `milliseconds` of real time. */
static void recheck(int milliseconds) {
  static _Atomic int word;
  uint64_t end = wall_time() + (uint64_t)milliseconds * ms;
  while (wall_time() < end)
    for (int count = 0; count < 100; ++count) REQUIRE(futex_wait(&word, 1, -1) == mismatch);
}

static pid_t spawn(char *mode) {
  char *args[] = {program, mode, NULL};
  pid_t pid;
  REQUIRE(posix_spawn(&pid, program, NULL, NULL, args, environ) == 0);
  return pid;
}
/** Spawn a child that computes until it is killed, and return once it does. */
static pid_t spawn_spinning(void) {
  int ready[2];
  char descriptor[16], byte;
  REQUIRE(pipe(ready) == 0);
  snprintf(descriptor, sizeof descriptor, "%d", ready[1]);
  char *args[] = {program, "child-spins", descriptor, NULL};
  pid_t pid;
  REQUIRE(posix_spawn(&pid, program, NULL, NULL, args, environ) == 0);
  REQUIRE(read(ready[0], &byte, 1) == 1);
  REQUIRE(close(ready[0]) == 0 && close(ready[1]) == 0);
  return pid;
}
static void child_spins(const char *descriptor) {
  REQUIRE(write(atoi(descriptor), "x", 1) == 1);
  spin(60000);
}
/** A child that exits once its parent writes the descriptor it was given. */
static void child_gated(const char *descriptor) {
  char byte;
  REQUIRE(read(atoi(descriptor), &byte, 1) == 1);
}
static Waited wait_for(pid_t pid, int options) {
  Waited result;
  REQUIRE(collect(by_pid, pid, options, &result) == 0 && result.pid == pid);
  return result;
}

static void idle(void) {
  uint64_t process = process_time(), thread = thread_time();
  rest(pause_ms);
  below("a sleeping thread is idle", thread_time() - thread, idle_ms);
  below("a sleeping process is idle", process_time() - process, idle_ms);
}

static int ends[2];
static void *write_later(void *arg) {
  rest(pause_ms);
  REQUIRE(write(ends[1], "x", 1) == 1);
  return arg;
}
static void blocked(void) {
  char byte;
  REQUIRE(pipe(ends) == 0);
  uint64_t process = process_time();
  pthread_t writer = start(write_later, NULL);
  REQUIRE(read(ends[0], &byte, 1) == 1);
  join(writer);
  below("a blocked read is idle", process_time() - process, idle_ms);
}

static void *compute_thread(void *arg) {
  compute(work_ms);
  return arg;
}
static void *spin_thread(void *arg) {
  spin(pause_ms);
  return arg;
}
static void busy(void) {
  uint64_t wall = wall_time(), process = process_time(), thread = thread_time();
  compute(work_ms);
  at_least("computing counts for the process", process_time() - process, work_ms);
  // One thread never uses more CPU time than time passes.
  uint64_t used = thread_time() - thread;
  show("and for no more than real time", used <= wall_time() - wall + 20 * ms, used);
  process = process_time();
  thread = thread_time();
  pthread_t first = start(compute_thread, NULL), second = start(compute_thread, NULL);
  join(first);
  join(second);
  at_least("two threads add up", process_time() - process, 2 * work_ms);
  below("the thread that joined them is idle", thread_time() - thread, idle_ms);
  process = process_time();
  join(start(spin_thread, NULL));
  at_least("a joined thread's time is complete", process_time() - process, spun_thread_ms);
  thread = thread_time();
  recheck(pause_ms);
  at_least("waits that cannot sleep count", thread_time() - thread, spun_thread_ms);
}

static void *never_drops(void *arg) {
  uint64_t process = 0, thread = 0, end = wall_time() + (uint64_t)pause_ms * ms;
  for (int round = 0; wall_time() < end; ++round) {
    uint64_t next_process = process_time(), next_thread = thread_time();
    REQUIRE(next_process >= process && next_thread >= thread);
    process = next_process;
    thread = next_thread;
    if (round % 1000 == 0) rest(1);
  }
  return arg;
}
static void steady(void) {
  pthread_t other = start(never_drops, NULL);
  never_drops(NULL);
  join(other);
  say("readings never drop\n");
}

static void children(void) {
  pid_t pid = spawn("child-compute");
  Waited child = wait_for(pid, exited | no_wait);
  at_least("a peek reports the child's time", child.used, work_ms);
  below("a peek adds nothing to the parent", children_time(), idle_ms);
  child = wait_for(pid, exited);
  REQUIRE(child.status == 0);
  at_least("a wait reports the child's time", child.used, work_ms);
  at_least("and adds it to the parent", children_time(), work_ms);

  uint64_t before = children_time();
  at_least("a child brings the children it waited for",
           wait_for(spawn("child-waits"), exited).used, work_ms);
  at_least("which the parent adds too", children_time() - before, work_ms);

  before = children_time();
  below("a child leaves out one it did not wait for", wait_for(spawn("child-ignores"), exited).used,
        idle_ms);
  below("and so does the parent", children_time() - before, idle_ms);
}

static void paused(void) {
  pid_t pid = spawn("child-stops");
  Waited child = wait_for(pid, stopped);
  at_least("a stopped child reports its time so far", child.used, work_ms);
  below("and adds nothing yet", children_time(), idle_ms);
  REQUIRE(kill(pid, SIGCONT) == 0);
  at_least("a continued child does too", wait_for(pid, continued).used, work_ms);
  REQUIRE(kill(pid, SIGKILL) == 0);
  at_least("its end adds all of it", wait_for(pid, exited).used, work_ms);
  at_least("to the parent", children_time(), work_ms);

  pid = spawn_spinning();
  rest(pause_ms);
  REQUIRE(kill(pid, SIGSTOP) == 0);
  uint64_t before = wait_for(pid, stopped).used;
  at_least("a child stopped while computing has its time", before, spun_child_ms);
  rest(3 * pause_ms);
  REQUIRE(kill(pid, SIGKILL) == 0);
  below("and uses none while it is stopped", wait_for(pid, exited).used - before, pause_ms);
}

static void killed(void) {
  pid_t pid = spawn_spinning();
  rest(pause_ms);
  REQUIRE(kill(pid, SIGKILL) == 0);
  Waited child = wait_for(pid, exited);
  REQUIRE(child.status == SIGKILL);
  at_least("a killed busy loop is charged", child.used, spun_child_ms);
  at_least("to the parent", children_time(), spun_child_ms);
}

static pid_t second;
static int release_first;
static Waited from_handler;
static void collect_second(int signal) {
  (void)signal;
  int saved = errno;
  Waited child = {0};
  if (!from_handler.pid && collect(by_pid, second, exited | no_hang, &child) == 0 && child.pid) {
    from_handler = child;
    // The first child exits only now, so the parent's wait for it outlasts this handler.
    char byte = 0;
    if (write(release_first, &byte, 1) != 1) _exit(1);
  }
  errno = saved;
}
static void handler(void) {
  struct sigaction action = {.sa_handler = collect_second, .sa_flags = SA_RESTART};
  REQUIRE(sigaction(SIGCHLD, &action, NULL) == 0);
  int gate[2];
  char descriptor[16];
  REQUIRE(pipe(gate) == 0);
  release_first = gate[1];
  snprintf(descriptor, sizeof descriptor, "%d", gate[0]);
  char *args[] = {program, "child-gated", descriptor, NULL};
  pid_t first;
  REQUIRE(posix_spawn(&first, program, NULL, NULL, args, environ) == 0);
  REQUIRE(close(gate[0]) == 0);
  // The handler runs only once it knows which child to collect.
  sigset_t chld, before;
  sigemptyset(&chld);
  sigaddset(&chld, SIGCHLD);
  REQUIRE(sigprocmask(SIG_BLOCK, &chld, &before) == 0);
  second = spawn("child-compute");
  REQUIRE(sigprocmask(SIG_SETMASK, &before, NULL) == 0);
  Waited child = {0};
  REQUIRE(collect(by_pid, first, exited, &child) == 0);
  below("a wait reports its own child", child.used, idle_ms);
  REQUIRE(from_handler.pid == second);
  at_least("and a handler the one it collected", from_handler.used, work_ms);
}

static void replace(void) {
  char *args[] = {program, "replaced", NULL};
  execve(program, args, environ);
  say("exec failed %d\n", errno);
  _exit(1);
}
static void *replace_thread(void *arg) {
  compute(work_ms);
  replace();
  return arg;
}
static void exec_main(void) {
  wait_for(spawn("child-compute"), exited);
  compute(work_ms);
  replace();
}
static void exec_thread(void) {
  wait_for(spawn("child-compute"), exited);
  compute(5 * work_ms);
  join(start(replace_thread, NULL));
}
static void replaced(void) {
  at_least("exec keeps the process's time", process_time(), work_ms);
  at_least("the calling thread's", thread_time(), work_ms);
  below("but not its siblings'", thread_time(), 4 * work_ms);
  at_least("and the children's", children_time(), work_ms);
}

static void run(const char *mode) {
  if (!strcmp(mode, "idle")) idle(), blocked();
  else if (!strcmp(mode, "busy")) busy(), steady();
  else if (!strcmp(mode, "children")) children();
  else if (!strcmp(mode, "paused")) paused();
  else if (!strcmp(mode, "killed")) killed();
  else if (!strcmp(mode, "handler")) handler();
  else if (!strcmp(mode, "exec")) exec_main();
  else if (!strcmp(mode, "exec-thread")) exec_thread();
  else if (!strcmp(mode, "replaced")) replaced();
  else if (!strcmp(mode, "child-compute")) compute(work_ms);
  else if (!strcmp(mode, "child-waits")) wait_for(spawn("child-compute"), exited);
  else if (!strcmp(mode, "child-ignores")) wait_for(spawn("child-compute"), exited | no_wait);
  else if (!strcmp(mode, "child-stops")) compute(work_ms), raise(SIGSTOP), rest(60000);
  else check(0, "known mode");
}

int main(int argc, char **argv) {
  program = argv[0];
  if (argc == 3 && !strcmp(argv[1], "child-spins")) child_spins(argv[2]);
  else if (argc == 3 && !strcmp(argv[1], "child-gated")) child_gated(argv[2]);
  else if (argc == 2) run(argv[1]);
  else check(0, "known arguments");
  return 0;
}

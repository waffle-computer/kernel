// Linux's pending sets: what the process is sent, what one thread is sent, and a timer's expiry.
// Each prints the same lines on Linux and Waffle. A handler reads the code, since glibc's
// sigtimedwait reports pthread_kill's SI_TKILL as SI_USER.
#define _GNU_SOURCE
#include "fixture.h"
#include <errno.h>
#include <signal.h>
#include <time.h>
#include <unistd.h>

enum { QUEUED = 42, FIRST_TIMER = 1, SECOND_TIMER = 2, MOST = 8, TICK_NS = 1000000 };

static char *program;
static pthread_t main_thread;
static volatile sig_atomic_t count;
static struct { int code, value, own; } seen[MOST];

static void record(int signal, siginfo_t *info, void *context) {
  if (count == MOST) return;
  seen[count].code = info->si_code;
  seen[count].own = info->si_pid == getpid();
  int has_value = info->si_code == SI_QUEUE || info->si_code == SI_TIMER;
  seen[count].value = has_value ? info->si_value.sival_int : 0;
  ++count;
}

static void catch_with_record(int signal) {
  struct sigaction action = {.sa_sigaction = record, .sa_flags = SA_SIGINFO};
  REQUIRE(!sigemptyset(&action.sa_mask) && !sigaction(signal, &action, NULL));
}

static void catch_signal(void) { catch_with_record(SIGUSR1); }

static sigset_t usr1(void) {
  sigset_t set;
  REQUIRE(!sigemptyset(&set) && !sigaddset(&set, SIGUSR1));
  return set;
}

static void mask(int how) {
  sigset_t set = usr1();
  REQUIRE(!pthread_sigmask(how, &set, NULL));
}

static int pending(void) {
  sigset_t set;
  REQUIRE(!sigpending(&set));
  return sigismember(&set, SIGUSR1);
}

// The next pending SIGUSR1, or 0.
static int take(siginfo_t *info) {
  sigset_t set = usr1();
  struct timespec now = {0, 0};
  int signal = sigtimedwait(&set, info, &now);
  REQUIRE(signal == SIGUSR1 || errno == EAGAIN);
  return signal == SIGUSR1;
}

static void send_main(void) { REQUIRE(!pthread_kill(main_thread, SIGUSR1)); }

static void send_process(void) {
  union sigval value = {.sival_int = QUEUED};
  REQUIRE(!sigqueue(getpid(), SIGUSR1, value));
}

static const char *code_name(int code) {
  if (code == SI_TKILL) return "tkill";
  if (code == SI_QUEUE) return "queue";
  if (code == SI_TIMER) return "timer";
  return code == SI_USER ? "user" : "other";
}

// Unblock SIGUSR1 and print what its handler was given, in order.
static void deliver(void) {
  catch_signal();
  count = 0;
  mask(SIG_UNBLOCK);
  say("delivered %d\n", (int)count);
  for (int i = 0; i < count; ++i) say("%s %d\n", code_name(seen[i].code), seen[i].value);
}

static void *send_both(void *arg) {
  send_process();
  send_main();
  // Each set keeps its first delivery.
  send_process();
  send_main();
  return arg;
}

// A signal sent to main and one sent to the process are two deliveries, main's own first.
static void separate(void) {
  mask(SIG_BLOCK);
  catch_signal();
  join(start(send_both, NULL));
  say("pending %d\n", pending());
  deliver();
}

static void *take_shared(void *arg) {
  siginfo_t info;
  say("thread pending %d\n", pending());
  REQUIRE(take(&info));
  say("thread took %s %d\n", code_name(info.si_code), info.si_value.sival_int);
  say("thread pending %d\n", pending());
  say("thread again %d\n", take(&info));
  return arg;
}

// A secondary takes the process's delivery and leaves main's.
static void shared(void) {
  mask(SIG_BLOCK);
  send_main();
  send_process();
  join(start(take_shared, NULL));
  say("main pending %d\n", pending());
  deliver();
}

static void replace(void) {
  char *args[] = {program, "after", NULL};
  char *env[] = {NULL};
  execve(program, args, env);
  say("exec failed %d\n", errno);
  _exit(1);
}

static void *replace_from_thread(void *arg) {
  replace();
  return arg;
}

static void after(void) {
  say("after pending %d\n", pending());
  catch_signal();
  mask(SIG_UNBLOCK);
  say("after delivered %d\n", (int)count);
}

// Another thread's exec ends main, so only the process's signal reaches the new program.
static void exec_thread(int with_process) {
  mask(SIG_BLOCK);
  send_main();
  if (with_process) send_process();
  start(replace_from_thread, NULL);
  for (;;) pause();
}

// Main's own exec keeps what was sent to it.
static void exec_main(void) {
  mask(SIG_BLOCK);
  send_main();
  replace();
}

static timer_t timer(int value) {
  struct sigevent event = {.sigev_notify = SIGEV_SIGNAL, .sigev_signo = SIGUSR1};
  event.sigev_value.sival_int = value;
  timer_t id;
  REQUIRE(!timer_create(CLOCK_MONOTONIC, &event, &id));
  return id;
}

static void arm(timer_t id, int seconds, int nanoseconds) {
  struct itimerspec next = {.it_value = {seconds, nanoseconds}};
  REQUIRE(!timer_settime(id, 0, &next, NULL));
}

static int armed(timer_t id) {
  struct itimerspec left;
  REQUIRE(!timer_gettime(id, &left));
  return left.it_value.tv_sec || left.it_value.tv_nsec;
}

// A one-shot timer reads unarmed once its signal is pending.
static void expire(timer_t id) {
  struct timespec pause = {0, TICK_NS};
  arm(id, 0, TICK_NS);
  while (armed(id)) nanosleep(&pause, NULL);
}

// Timers never merge, with each other or with a signal sent to the process.
static void timers(void) {
  mask(SIG_BLOCK);
  REQUIRE(!kill(getpid(), SIGUSR1));
  expire(timer(FIRST_TIMER));
  expire(timer(SECOND_TIMER));
  deliver();
}

// Nothing is delivered for a withdrawn expiry. Linux's sigpending may still show it until then.
static void say_withdrawn(const char *name) {
  siginfo_t info;
  int taken = take(&info);
  say("%s %d pending %d\n", name, taken, pending());
}

// Setting or deleting a timer takes back the signal of an earlier expiry.
static void withdrawn(void) {
  siginfo_t info;
  mask(SIG_BLOCK);
  timer_t id = timer(FIRST_TIMER);
  expire(id);
  arm(id, 0, 0);
  say_withdrawn("disarmed");
  say("overrun %d\n", timer_getoverrun(id));
  expire(id);
  arm(id, 1000, 0);
  say_withdrawn("rearmed");
  expire(id);
  REQUIRE(!timer_delete(id));
  say_withdrawn("deleted");
  // One sent beside it stays.
  id = timer(FIRST_TIMER);
  send_process();
  expire(id);
  REQUIRE(!timer_delete(id));
  REQUIRE(take(&info));
  say("left %s %d\n", code_name(info.si_code), info.si_value.sival_int);
  say("more %d\n", take(&info));
}

// A blocked signal stays pending although it is ignored, a timer's included.
static void ignored(void) {
  siginfo_t info;
  REQUIRE(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
  mask(SIG_BLOCK);
  timer_t id = timer(FIRST_TIMER);
  expire(id);
  REQUIRE(take(&info));
  say("took %s %d\n", code_name(info.si_code), info.si_value.sival_int);
  expire(id);
  say("pending %d\n", pending());
  mask(SIG_UNBLOCK);
  mask(SIG_BLOCK);
  say("unblocked pending %d\n", pending());
  expire(id);
  send_main();
  send_process();
  // Ignoring a signal again discards it from every set.
  REQUIRE(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
  say("ignored pending %d\n", pending());
}

static void *end_at_once(void *arg) { return arg; }

static void write_unread(int end) { REQUIRE(write(end, "x", 1) == -1 && errno == EPIPE); }

// The SIGPIPE of main's write and main's raise of one differ in their code. Both name the process.
static void written(void) {
  int ends[2];
  sigset_t set;
  REQUIRE(!pipe(ends) && !close(ends[0]));
  REQUIRE(!sigemptyset(&set) && !sigaddset(&set, SIGPIPE));
  join(start(end_at_once, NULL));
  catch_with_record(SIGPIPE);
  write_unread(ends[1]);
  REQUIRE(!raise(SIGPIPE));
  REQUIRE(!pthread_sigmask(SIG_BLOCK, &set, NULL));
  write_unread(ends[1]);
  say("blocked %d\n", (int)count);
  REQUIRE(!pthread_sigmask(SIG_UNBLOCK, &set, NULL));
  for (int i = 0; i < count; ++i) say("%s own %d\n", code_name(seen[i].code), seen[i].own);
}

int main(int argc, char **argv) {
  REQUIRE(argc == 2);
  program = argv[0];
  main_thread = pthread_self();
  const char *mode = argv[1];
  if (!strcmp(mode, "after")) after();
  if (!strcmp(mode, "separate")) separate();
  if (!strcmp(mode, "shared")) shared();
  if (!strcmp(mode, "exec-main")) exec_main();
  if (!strcmp(mode, "exec-thread")) exec_thread(0);
  if (!strcmp(mode, "exec-process")) exec_thread(1);
  if (!strcmp(mode, "timers")) timers();
  if (!strcmp(mode, "withdrawn")) withdrawn();
  if (!strcmp(mode, "ignored")) ignored();
  if (!strcmp(mode, "written")) written();
  return 0;
}

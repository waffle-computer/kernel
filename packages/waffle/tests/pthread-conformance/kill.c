// pthread_kill and raise across threads. Each mode prints the same lines on Linux and Waffle.
// Reserved numbers are libc's: glibc keeps 32 and 33 (SIGRTMIN 34), musl and Waffle 32 to 34
// (SIGRTMIN 35), so the probe names them as 32 to SIGRTMIN - 1.
#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include "live-threads.h"
#ifdef __wasi__
int __waffle_thread_kill_hook(int local, int sig);
#else
#include <sys/syscall.h>
#endif

#define RESERVED_FIRST 32
#define OUT_OF_RANGE 65
#define UNUSED_THREAD 999999
#define WAIT_TICKS 5000

static volatile sig_atomic_t hits;
static pthread_t handled_on;
static pthread_t target;
static volatile int ready, done;

static void handler(int sig) {
  (void)sig;
  handled_on = pthread_self();
  ++hits;
}

static int install(void) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = handler;
  sigemptyset(&action.sa_mask);
  return sigaction(SIGUSR1, &action, NULL);
}

static void tick(void) {
  struct timespec pause = {0, 1000000};
  nanosleep(&pause, NULL);
}

static int wait_for_hit(void) {
  for (int i = 0; i < WAIT_TICKS && !hits; ++i) tick();
  return hits != 0;
}

static void *self_kill(void *arg) {
  (void)arg;
  int sent = pthread_kill(pthread_self(), SIGUSR1);
  printf("secondary self %d before-return %d on-self %d\n", sent, (int)hits,
         pthread_equal(handled_on, pthread_self()));
  return NULL;
}

static int self(void) {
  int sent = pthread_kill(pthread_self(), SIGUSR1);
  printf("main self %d before-return %d on-self %d\n", sent, (int)hits,
         pthread_equal(handled_on, pthread_self()));
  hits = 0;
  pthread_t thread;
  if (pthread_create(&thread, NULL, self_kill, NULL)) return 2;
  return pthread_join(thread, NULL) ? 2 : 0;
}

static void *wait_for_signal(void *arg) {
  (void)arg;
  __atomic_store_n(&ready, 1, __ATOMIC_RELEASE);
  int got = wait_for_hit();
  printf("sibling got %d on-target %d\n", got, pthread_equal(handled_on, pthread_self()));
  return NULL;
}

static int sibling(void) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, wait_for_signal, NULL)) return 2;
  while (!__atomic_load_n(&ready, __ATOMIC_ACQUIRE)) tick();
  int sent = pthread_kill(thread, SIGUSR1);
  if (pthread_join(thread, NULL)) return 2;
  // Printed after the join, as the thread's own line can otherwise come first or second.
  printf("sent %d\n", sent);
  return 0;
}

static void *kill_main(void *arg) {
  (void)arg;
  printf("sent %d\n", pthread_kill(target, SIGUSR1));
  fflush(stdout);
  return NULL;
}

static int to_main(void) {
  target = pthread_self();
  pthread_t thread;
  if (pthread_create(&thread, NULL, kill_main, NULL)) return 2;
  if (pthread_join(thread, NULL)) return 2;
  int got = wait_for_hit();
  printf("main got %d on-main %d\n", got, pthread_equal(handled_on, target));
  return 0;
}

static void *finish(void *arg) { return arg; }

// An exited thread that is not yet joined reads as success in glibc, musl and Waffle.
static int exited(void) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, finish, NULL)) return 2;
  await_other_exits();
  printf("exited 0:%d usr1:%d\n", pthread_kill(thread, 0), pthread_kill(thread, SIGUSR1));
  if (pthread_join(thread, NULL)) return 2;
  // A thread that was still running would have handled the signal before its join.
  printf("hits %d\n", (int)hits);
  return 0;
}

static void *linger(void *arg) {
  while (!__atomic_load_n(&done, __ATOMIC_ACQUIRE)) tick();
  return arg;
}

static int zero(void) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, linger, NULL)) return 2;
  printf("zero self %d sibling %d\n", pthread_kill(pthread_self(), 0), pthread_kill(thread, 0));
  __atomic_store_n(&done, 1, __ATOMIC_RELEASE);
  return pthread_join(thread, NULL) ? 2 : 0;
}

static int invalid(void) {
  pthread_t self = pthread_self();
  int ok = pthread_kill(self, -1) == EINVAL && pthread_kill(self, OUT_OF_RANGE) == EINVAL;
  for (int sig = RESERVED_FIRST; sig < SIGRTMIN; ++sig) ok &= pthread_kill(self, sig) == EINVAL;
  errno = 0;
  int raised = raise(SIGRTMIN - 1);
  printf("invalid %d raise %d errno-einval %d\n", ok, raised, errno == EINVAL);
  return 0;
}

// The kernel's own answer for a thread it does not know.
static int esrch(void) {
#ifdef __wasi__
  int result = __waffle_thread_kill_hook(UNUSED_THREAD, 0);
#else
  int result = syscall(SYS_tgkill, getpid(), UNUSED_THREAD, 0) ? -errno : 0;
#endif
  printf("esrch %d\n", result == -ESRCH);
  return 0;
}

static void *raise_here(void *arg) {
  (void)arg;
  int raised = raise(SIGUSR1);
  printf("raise %d before-return %d on-self %d\n", raised, (int)hits,
         pthread_equal(handled_on, pthread_self()));
  return NULL;
}

static int raise_secondary(void) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, raise_here, NULL)) return 2;
  return pthread_join(thread, NULL) ? 2 : 0;
}

static int reserved_member(const sigset_t *set) {
  for (int sig = RESERVED_FIRST; sig < SIGRTMIN; ++sig)
    if (sigismember(set, sig)) return 1;
  return 0;
}

// A mask that tries to block every signal is cleared of the reserved ones.
static void *mask_here(void *arg) {
  (void)arg;
  sigset_t all, old, now, pending;
  memset(&all, 0xff, sizeof all);
  int set = pthread_sigmask(SIG_SETMASK, &all, &old);
  pthread_sigmask(SIG_SETMASK, NULL, &now);
  pthread_kill(pthread_self(), SIGUSR1);
  sigpending(&pending);
  printf("mask %d reserved-now %d usr1-blocked %d pending-usr1 %d reserved-pending %d\n", set,
         reserved_member(&now), sigismember(&now, SIGUSR1), sigismember(&pending, SIGUSR1),
         reserved_member(&pending));
  sigset_t usr1;
  sigemptyset(&usr1);
  sigaddset(&usr1, SIGUSR1);
  pthread_sigmask(SIG_UNBLOCK, &usr1, &old);
  printf("unblocked hits %d reserved-old %d\n", (int)hits, reserved_member(&old));
  return NULL;
}

static int mask(void) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, mask_here, NULL)) return 2;
  return pthread_join(thread, NULL) ? 2 : 0;
}

// sigwaitinfo on a secondary takes the signal sent to it while it blocks it.
static void *sigwait_here(void *arg) {
  (void)arg;
  sigset_t usr1;
  sigemptyset(&usr1);
  sigaddset(&usr1, SIGUSR1);
  pthread_sigmask(SIG_BLOCK, &usr1, NULL);
  __atomic_store_n(&ready, 1, __ATOMIC_RELEASE);
  siginfo_t info;
  int got = sigwaitinfo(&usr1, &info);
  printf("waited %d own-pid %d hits %d\n", got, info.si_pid == getpid(), (int)hits);
  return NULL;
}

static int wait_private(void) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, sigwait_here, NULL)) return 2;
  while (!__atomic_load_n(&ready, __ATOMIC_ACQUIRE)) tick();
  int sent = pthread_kill(thread, SIGUSR1);
  if (pthread_join(thread, NULL)) return 2;
  printf("sent %d\n", sent);
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  if (argc != 2 || install()) return 2;
  const char *mode = argv[1];
  if (!strcmp(mode, "self")) return self();
  if (!strcmp(mode, "sibling")) return sibling();
  if (!strcmp(mode, "main")) return to_main();
  if (!strcmp(mode, "exited")) return exited();
  if (!strcmp(mode, "zero")) return zero();
  if (!strcmp(mode, "invalid")) return invalid();
  if (!strcmp(mode, "esrch")) return esrch();
  if (!strcmp(mode, "raise")) return raise_secondary();
  if (!strcmp(mode, "mask")) return mask();
  if (!strcmp(mode, "wait")) return wait_private();
  return 2;
}

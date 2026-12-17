// ppoll and pselect with a mask on a secondary thread: the thread's own mask changes for the wait,
// and both stay cancellation points. The expected output is this program's on Linux.
#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/select.h>
#include <time.h>
#include <unistd.h>

#define SETTLE_NSEC 50000000L

typedef int (*wait_call)(const sigset_t *mask);

static const char *error_name(int error) {
  switch (error) {
  case EINTR: return "EINTR";
  case EINVAL: return "EINVAL";
  case EBADF: return "EBADF";
  default: return strerror(error);
  }
}

static int idle_fd;
static pthread_barrier_t started;
static volatile sig_atomic_t handled;
static pthread_t handler_thread;
static int cleanups;

static int ppoll_wait(const sigset_t *mask) {
  struct pollfd entry = {.fd = idle_fd, .events = POLLIN};
  return ppoll(&entry, 1, NULL, mask);
}

static int pselect_wait(const sigset_t *mask) {
  fd_set reads;
  FD_ZERO(&reads);
  FD_SET(idle_fd, &reads);
  return pselect(idle_fd + 1, &reads, NULL, NULL, NULL, mask);
}

static int pselect_signals(const sigset_t *mask) {
  return pselect(0, NULL, NULL, NULL, NULL, mask);
}

static int poll_nothing(const sigset_t *mask) {
  (void)mask;
  return poll(NULL, 0, -1);
}

static void on_signal(int sig) {
  (void)sig;
  handled++;
  handler_thread = pthread_self();
}

static void on_cancel(void *arg) {
  (void)arg;
  cleanups++;
}

// Lets the other thread reach its wait. Every case also passes when it has not.
static void settle(void) {
  struct timespec pause = {0, SETTLE_NSEC};
  nanosleep(&pause, NULL);
}

static void *interrupted(void *arg) {
  sigset_t none, after;
  sigemptyset(&none);
  pthread_barrier_wait(&started);
  int got = (*(wait_call *)arg)(&none);
  int error = errno;
  pthread_sigmask(SIG_BLOCK, NULL, &after);
  printf("%d %s handled=%d on-waiter=%d after=%d\n", got, error_name(error), (int)handled,
         pthread_equal(handler_thread, pthread_self()) != 0, sigismember(&after, SIGUSR1));
  return NULL;
}

static void *canceled(void *arg) {
  sigset_t full;
  sigfillset(&full);
  pthread_cleanup_push(on_cancel, NULL);
  pthread_barrier_wait(&started);
  (*(wait_call *)arg)(&full);
  puts("the wait returned");
  pthread_cleanup_pop(0);
  return NULL;
}

static void run_signal(const char *name, wait_call call) {
  pthread_t thread;
  handled = 0;
  printf("%s signal: ", name);
  fflush(stdout);
  pthread_create(&thread, NULL, interrupted, &call);
  pthread_barrier_wait(&started);
  settle();
  pthread_kill(thread, SIGUSR1);
  pthread_join(thread, NULL);
}

static void run_cancel(const char *name, wait_call call) {
  pthread_t thread;
  void *result;
  cleanups = 0;
  pthread_create(&thread, NULL, canceled, &call);
  pthread_barrier_wait(&started);
  settle();
  pthread_cancel(thread);
  pthread_join(thread, &result);
  printf("%s cancel: canceled=%d cleanups=%d\n", name, result == PTHREAD_CANCELED, cleanups);

  pthread_create(&thread, NULL, canceled, &call);
  pthread_cancel(thread);
  pthread_barrier_wait(&started);
  pthread_join(thread, &result);
  printf("%s early cancel: canceled=%d cleanups=%d\n", name, result == PTHREAD_CANCELED, cleanups);
}

static void run(const char *name, wait_call call) {
  run_signal(name, call);
  run_cancel(name, call);
}

int main(void) {
  int idle[2];
  sigset_t blocked;
  if (pipe(idle) || pthread_barrier_init(&started, NULL, 2)) return 1;
  idle_fd = idle[0];
  struct sigaction action = {.sa_handler = on_signal, .sa_flags = SA_RESTART};
  if (sigaction(SIGUSR1, &action, NULL)) return 2;
  // Threads inherit this mask, so only the wait's own lets the signal in.
  sigemptyset(&blocked);
  sigaddset(&blocked, SIGUSR1);
  pthread_sigmask(SIG_SETMASK, &blocked, NULL);
  run("ppoll", ppoll_wait);
  run("pselect", pselect_wait);
  run("pselect on signals", pselect_signals);
  run_cancel("poll on nothing", poll_nothing);
  return 0;
}

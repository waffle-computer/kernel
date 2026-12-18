// Deferred pthread_cancel at each kind of cancellation point, compared with Linux. Each mode
// cancels threads that wait in, or reach, one point and prints what the main thread saw. A cancel
// can land before a thread enters its wait or while it waits, and both act the same way, so no
// line depends on timing.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sched.h>
#include <semaphore.h>
#include <signal.h>
#include <stddef.h>
#include <sys/epoll.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include "fixture.h"
#include "live-threads.h"

enum { HANDLERS = 3, LONG_SECONDS = 60, SETTLE_MS = 20, CHUNK = 4096, NOT_RETURNED = -2 };

static atomic_int ready;
static int fds[2];
static int order[HANDLERS];
static int handlers_run;
static int held;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t never = PTHREAD_COND_INITIALIZER;
static sem_t empty_semaphore;
static pthread_t peer;
static pthread_t initial;
static atomic_int returned = NOT_RETURNED;
static atomic_int reached;
static atomic_int old_state;
static atomic_int cancel_sent;

static void sleep_ms(long ms) {
  struct timespec delay = {ms / 1000, (ms % 1000) * 1000000L};
  while (nanosleep(&delay, &delay) != 0 && errno == EINTR) {
  }
}

static void await_ready(void) {
  while (!atomic_load(&ready)) sleep_ms(1);
  // Give the thread time to block, so most runs cancel a waiting thread.
  sleep_ms(SETTLE_MS);
}

/** Starts `entry`, cancels it once it is about to wait and reports whether it exited canceled. */
static int cancel_waiter(void *(*entry)(void *)) {
  atomic_store(&ready, 0);
  pthread_t thread = start(entry, NULL);
  await_ready();
  REQUIRE(pthread_cancel(thread) == 0);
  return join(thread) == PTHREAD_CANCELED;
}

static void report(const char *point, void *(*entry)(void *)) {
  say("%s canceled %d\n", point, cancel_waiter(entry));
}

static void *wait_read(void *arg) {
  char byte;
  atomic_store(&ready, 1);
  return read(fds[0], &byte, 1) == 1 ? arg : NULL;
}

static void *wait_write(void *arg) {
  char byte = 'w';
  atomic_store(&ready, 1);
  return write(fds[1], &byte, 1) == 1 ? arg : NULL;
}

static void set_blocking(int fd, int blocking) {
  int flags = fcntl(fd, F_GETFL);
  REQUIRE(flags >= 0);
  REQUIRE(fcntl(fd, F_SETFL, blocking ? flags & ~O_NONBLOCK : flags | O_NONBLOCK) == 0);
}

/** Fills the pipe so that even a one-byte write blocks. */
static void fill_pipe(void) {
  static char chunk[CHUNK];
  set_blocking(fds[1], 0);
  while (write(fds[1], chunk, sizeof chunk) > 0) {
  }
  REQUIRE(errno == EAGAIN);
  while (write(fds[1], chunk, 1) > 0) {
  }
  REQUIRE(errno == EAGAIN);
  set_blocking(fds[1], 1);
}

static void open_pipe(void) { REQUIRE(pipe2(fds, O_CLOEXEC) == 0); }

static void close_pair(void) {
  REQUIRE(close(fds[0]) == 0 && close(fds[1]) == 0);
}

static int pipe_points(void) {
  open_pipe();
  report("read", wait_read);
  fill_pipe();
  report("write", wait_write);
  close_pair();
  return 0;
}

static void observe_lock(void *arg) {
  held = pthread_mutex_trylock(arg) == EBUSY;
  REQUIRE(pthread_mutex_unlock(arg) == 0);
}

static void *wait_condition(void *arg) {
  REQUIRE(pthread_mutex_lock(&lock) == 0);
  pthread_cleanup_push(observe_lock, &lock);
  atomic_store(&ready, 1);
  for (;;) pthread_cond_wait(&never, &lock);
  pthread_cleanup_pop(0);
  return arg;
}

static void *wait_semaphore(void *arg) {
  atomic_store(&ready, 1);
  (void)sem_wait(&empty_semaphore);
  return arg;
}

static void *wait_pause(void *arg) {
  atomic_store(&ready, 1);
  for (;;) pause();
  return arg;
}

static void *wait_join(void *arg) {
  atomic_store(&ready, 1);
  (void)pthread_join(peer, NULL);
  return arg;
}

/** A thread joining a thread that never exits is canceled, and the joined thread stays joinable. */
static int futex_points(void) {
  report("cond_wait", wait_condition);
  say("cond_wait mutex held %d\n", held);
  REQUIRE(sem_init(&empty_semaphore, 0, 0) == 0);
  report("sem_wait", wait_semaphore);
  atomic_store(&ready, 0);
  peer = start(wait_pause, NULL);
  await_ready();
  report("pthread_join", wait_join);
  REQUIRE(pthread_cancel(peer) == 0);
  say("joined peer canceled %d\n", join(peer) == PTHREAD_CANCELED);
  return 0;
}

static void *wait_nanosleep(void *arg) {
  struct timespec delay = {LONG_SECONDS, 0};
  atomic_store(&ready, 1);
  (void)nanosleep(&delay, NULL);
  return arg;
}

static void *wait_clock_nanosleep(void *arg) {
  struct timespec delay = {LONG_SECONDS, 0};
  atomic_store(&ready, 1);
  (void)clock_nanosleep(CLOCK_MONOTONIC, 0, &delay, NULL);
  return arg;
}

static void *wait_sleep(void *arg) {
  atomic_store(&ready, 1);
  (void)sleep(LONG_SECONDS);
  return arg;
}

static int sleep_points(void) {
  report("nanosleep", wait_nanosleep);
  report("clock_nanosleep", wait_clock_nanosleep);
  report("sleep", wait_sleep);
  return 0;
}

static void *wait_poll(void *arg) {
  struct pollfd entry = {.fd = fds[0], .events = POLLIN};
  atomic_store(&ready, 1);
  (void)poll(&entry, 1, -1);
  return arg;
}

static void *wait_select(void *arg) {
  fd_set readable;
  FD_ZERO(&readable);
  FD_SET(fds[0], &readable);
  atomic_store(&ready, 1);
  (void)select(fds[0] + 1, &readable, NULL, NULL, NULL);
  return arg;
}

static int epoll_fd;

static void *wait_epoll(void *arg) {
  struct epoll_event event;
  atomic_store(&ready, 1);
  (void)epoll_wait(epoll_fd, &event, 1, -1);
  return arg;
}

static int poll_points(void) {
  open_pipe();
  report("poll", wait_poll);
  report("select", wait_select);
  epoll_fd = epoll_create1(EPOLL_CLOEXEC);
  REQUIRE(epoll_fd >= 0);
  struct epoll_event event = {.events = EPOLLIN};
  REQUIRE(epoll_ctl(epoll_fd, EPOLL_CTL_ADD, fds[0], &event) == 0);
  report("epoll_wait", wait_epoll);
  REQUIRE(close(epoll_fd) == 0);
  close_pair();
  return 0;
}

static void *wait_accept(void *arg) {
  atomic_store(&ready, 1);
  (void)accept(fds[0], NULL, NULL);
  return arg;
}

static void *wait_recv(void *arg) {
  char byte;
  atomic_store(&ready, 1);
  (void)recv(fds[0], &byte, 1, 0);
  return arg;
}

/** An abstract Unix socket name of this process's own. */
static socklen_t listener_address(struct sockaddr_un *address) {
  memset(address, 0, sizeof *address);
  address->sun_family = AF_UNIX;
  int length = snprintf(address->sun_path + 1, sizeof address->sun_path - 1, "cancel-%d",
                        (int)getpid());
  return (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + length);
}

static int socket_points(void) {
  struct sockaddr_un address;
  socklen_t length = listener_address(&address);
  fds[0] = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  REQUIRE(fds[0] >= 0);
  REQUIRE(bind(fds[0], (struct sockaddr *)&address, length) == 0);
  REQUIRE(listen(fds[0], 1) == 0);
  report("accept", wait_accept);
  REQUIRE(close(fds[0]) == 0);
  REQUIRE(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, fds) == 0);
  report("recv", wait_recv);
  close_pair();
  return 0;
}

static void *wait_sigsuspend(void *arg) {
  sigset_t empty;
  sigemptyset(&empty);
  atomic_store(&ready, 1);
  (void)sigsuspend(&empty);
  return arg;
}

static void *wait_sigwait(void *arg) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR2);
  REQUIRE(pthread_sigmask(SIG_BLOCK, &set, NULL) == 0);
  int sig = 0;
  atomic_store(&ready, 1);
  (void)sigwait(&set, &sig);
  return arg;
}

// sigwait is a point as well, on every thread. main-sigwait covers it.
static int signal_points(void) {
  report("pause", wait_pause);
  report("sigsuspend", wait_sigsuspend);
  return 0;
}

static void record(void *arg) { order[handlers_run++] = (int)(ptrdiff_t)arg; }

static void *wait_with_handlers(void *arg) {
  pthread_cleanup_push(record, (void *)1);
  pthread_cleanup_push(record, (void *)2);
  pthread_cleanup_push(record, (void *)3);
  wait_read(arg);
  pthread_cleanup_pop(0);
  pthread_cleanup_pop(0);
  pthread_cleanup_pop(0);
  return arg;
}

static int lifo(void) {
  open_pipe();
  int canceled = cancel_waiter(wait_with_handlers);
  say("lifo canceled %d handlers %d order %d%d%d\n", canceled, handlers_run, order[0], order[1],
      order[2]);
  close_pair();
  return 0;
}

/** A disabled cancel lets the read finish and acts at the next pthread_testcancel. */
static void *disabled_read(void *arg) {
  char byte;
  int old = -1;
  REQUIRE(pthread_setcancelstate(PTHREAD_CANCEL_DISABLE, NULL) == 0);
  atomic_store(&ready, 1);
  atomic_store(&returned, (int)read(fds[0], &byte, 1));
  REQUIRE(pthread_setcancelstate(PTHREAD_CANCEL_ENABLE, &old) == 0);
  atomic_store(&old_state, old);
  pthread_testcancel();
  atomic_store(&reached, 1);
  return arg;
}

static int disabled(void) {
  open_pipe();
  atomic_store(&ready, 0);
  pthread_t thread = start(disabled_read, NULL);
  await_ready();
  REQUIRE(pthread_cancel(thread) == 0);
  sleep_ms(SETTLE_MS);
  REQUIRE(write(fds[1], "d", 1) == 1);
  int canceled = join(thread) == PTHREAD_CANCELED;
  say("disabled read %d old-disabled %d canceled %d after-testcancel %d\n",
      atomic_load(&returned), atomic_load(&old_state) == PTHREAD_CANCEL_DISABLE, canceled,
      atomic_load(&reached));
  close_pair();
  return 0;
}

static void *committed_read(void *arg) {
  char byte;
  atomic_store(&ready, 1);
  atomic_store(&returned, (int)read(fds[0], &byte, 1));
  // Wait for the cancel outside any point, so a read that returned is canceled at the test.
  while (!atomic_load(&cancel_sent)) sched_yield();
  pthread_testcancel();
  return arg;
}

/**
 * The byte arrives before the cancel. Either the read returned it and the cancel acted at
 * pthread_testcancel, or the cancel acted in the read and the byte is still in the pipe: a
 * canceled read never consumes data.
 */
static int committed(void) {
  open_pipe();
  atomic_store(&ready, 0);
  atomic_store(&cancel_sent, 0);
  pthread_t thread = start(committed_read, NULL);
  await_ready();
  REQUIRE(write(fds[1], "c", 1) == 1);
  REQUIRE(pthread_cancel(thread) == 0);
  atomic_store(&cancel_sent, 1);
  int canceled = join(thread) == PTHREAD_CANCELED;
  char byte;
  set_blocking(fds[0], 0);
  int left = read(fds[0], &byte, 1) == 1;
  int consumed = atomic_load(&returned) == 1;
  say("committed canceled %d consistent %d\n", canceled, consumed != left);
  close_pair();
  return 0;
}

static atomic_int first_in;
static atomic_int second_sent;
static atomic_int second_in;

/** Runs until the second signal is pending behind it. */
static void hold_first(int sig) {
  (void)sig;
  atomic_store(&first_in, 1);
  while (!atomic_load(&second_sent)) sched_yield();
}

/** Runs until the cancel was sent. */
static void hold_second(int sig) {
  (void)sig;
  atomic_store(&second_in, 1);
  while (!atomic_load(&cancel_sent)) sched_yield();
}

static void restart_with(int sig, void (*handler)(int)) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = handler;
  action.sa_flags = SA_RESTART;
  sigemptyset(&action.sa_mask);
  sigaddset(&action.sa_mask, SIGUSR1);
  sigaddset(&action.sa_mask, SIGUSR2);
  REQUIRE(sigaction(sig, &action, NULL) == 0);
}

/**
 * Two SA_RESTART handlers interrupt a read, and the cancel comes while the second runs. The
 * first handler would restart the read, but the read is a cancellation point, so the cancel acts.
 */
static int restarting(void) {
  open_pipe();
  restart_with(SIGUSR1, hold_first);
  restart_with(SIGUSR2, hold_second);
  atomic_store(&ready, 0);
  atomic_store(&cancel_sent, 0);
  pthread_t thread = start(wait_read, NULL);
  await_ready();
  REQUIRE(pthread_kill(thread, SIGUSR1) == 0);
  while (!atomic_load(&first_in)) sched_yield();
  REQUIRE(pthread_kill(thread, SIGUSR2) == 0);
  atomic_store(&second_sent, 1);
  while (!atomic_load(&second_in)) sched_yield();
  REQUIRE(pthread_cancel(thread) == 0);
  atomic_store(&cancel_sent, 1);
  say("restarting canceled %d\n", join(thread) == PTHREAD_CANCELED);
  close_pair();
  return 0;
}

static void *finish(void *arg) { return arg; }

/** An exited thread that is not yet joined takes the cancel and keeps its own result. */
static int exited(void) {
  pthread_t thread = start(finish, &ready);
  await_other_exits();
  int sent = pthread_cancel(thread);
  say("exited cancel %d result-kept %d\n", sent, join(thread) == &ready);
  return 0;
}

static void *cancel_initial(void *arg) {
  await_ready();
  REQUIRE(pthread_cancel(initial) == 0);
  say("main canceled %d\n", join(initial) == PTHREAD_CANCELED);
  return arg;
}

/** The main thread is canceled in `wait`, and the process exits 0 with its last thread. */
static int cancel_main(void *(*wait)(void *)) {
  initial = pthread_self();
  atomic_store(&ready, 0);
  start(cancel_initial, NULL);
  wait(NULL);
  return 1;
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  const char *mode = argv[1];
  if (!strcmp(mode, "pipe")) return pipe_points();
  if (!strcmp(mode, "futex")) return futex_points();
  if (!strcmp(mode, "sleep")) return sleep_points();
  if (!strcmp(mode, "poll")) return poll_points();
  if (!strcmp(mode, "socket")) return socket_points();
  if (!strcmp(mode, "signal")) return signal_points();
  if (!strcmp(mode, "lifo")) return lifo();
  if (!strcmp(mode, "disabled")) return disabled();
  if (!strcmp(mode, "committed")) return committed();
  if (!strcmp(mode, "restarting")) return restarting();
  if (!strcmp(mode, "exited")) return exited();
  if (!strcmp(mode, "main")) return cancel_main(wait_pause);
  if (!strcmp(mode, "main-sigwait")) return cancel_main(wait_sigwait);
  return 2;
}

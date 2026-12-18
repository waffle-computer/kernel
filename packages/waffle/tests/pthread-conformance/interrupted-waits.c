// What a signal handler does to a thread that waits on a pthread object. Only
// the semaphore waits report it: sem_wait unless the action has SA_RESTART, and
// sem_timedwait always. Every mode but race and busy runs with a worker waiting
// and then with main waiting.
#include "fixture.h"
#include <semaphore.h>
#include <signal.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#ifdef __wasm__
#include <wasi/libc.h>
#endif

#define FAR_SECONDS 100
// About 317 years, more than 64-bit nanoseconds hold.
#define LONG_SECONDS 10000000000
#define SETTLE_US 20000
#define POLL_US 1000
#define HANDLERS 5
#define RACE_ROUNDS 100

typedef void *entry(void *);

static sem_t sem, prepared;
static pthread_t waiter;
static atomic_int handled, returned;

static void on_usr1(int signal) {
  (void)signal;
  atomic_fetch_add(&handled, 1);
}

static void on_usr2(int signal) {
  (void)signal;
  REQUIRE(sem_post(&sem) == 0);
  atomic_fetch_add(&handled, 1);
}

// `blocked` is a signal the handler runs with blocked, or 0.
static void install_blocking(int signal, void (*handler)(int), int flags, int blocked) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = handler;
  action.sa_flags = flags;
  REQUIRE(sigemptyset(&action.sa_mask) == 0);
  if (blocked) REQUIRE(sigaddset(&action.sa_mask, blocked) == 0);
  REQUIRE(sigaction(signal, &action, NULL) == 0);
}

static void install(int signal, void (*handler)(int), int flags) {
  install_blocking(signal, handler, flags, 0);
}

static const struct timespec *seconds_ahead(time_t seconds) {
  static _Thread_local struct timespec at;
  REQUIRE(clock_gettime(CLOCK_REALTIME, &at) == 0);
  at.tv_sec += seconds;
  return &at;
}

static const struct timespec *far(void) { return seconds_ahead(FAR_SECONDS); }

static void wait_for(sem_t *semaphore) {
  while (sem_wait(semaphore) != 0)
    REQUIRE(errno == EINTR);
}

static const char *outcome(int result) {
  if (result == 0) return "took a unit";
  return errno == EINTR ? "EINTR" : strerror(errno);
}

static void run_one(entry *waits, entry *acts, int on_main) {
  REQUIRE(sem_init(&sem, 0, 0) == 0);
  REQUIRE(sem_init(&prepared, 0, 0) == 0);
  atomic_store(&handled, 0);
  atomic_store(&returned, 0);
  say("%s waits\n", on_main ? "main" : "worker");
  waiter = pthread_self();
  pthread_t other = start(on_main ? acts : waits, NULL);
  if (!on_main) waiter = other;
  (on_main ? waits : acts)(NULL);
  join(other);
}

static void run(entry *waits, entry *acts) {
  run_one(waits, acts, 0);
  run_one(waits, acts, 1);
}

static void *waits_plain(void *unused) {
  const char *result = outcome(sem_wait(&sem));
  atomic_store(&returned, 1);
  say("sem_wait %s\n", result);
  return unused;
}

static void *waits_timed(void *unused) {
  const char *result = outcome(sem_timedwait(&sem, far()));
  atomic_store(&returned, 1);
  say("sem_timedwait %s\n", result);
  return unused;
}

static void *waits_long(void *unused) {
  const char *result = outcome(sem_timedwait(&sem, seconds_ahead(LONG_SECONDS)));
  atomic_store(&returned, 1);
  say("long sem_timedwait %s\n", result);
  return unused;
}

// A signal that arrives before the wait begins does not end it, so this sends
// more until one does.
static void *sends_until_returned(void *unused) {
  while (!atomic_load(&returned)) {
    pthread_kill(waiter, SIGUSR1);
    usleep(POLL_US);
  }
  return unused;
}

static void send_and_wait(int signal) {
  int before = atomic_load(&handled);
  REQUIRE(pthread_kill(waiter, signal) == 0);
  while (atomic_load(&handled) == before)
    usleep(POLL_US);
}

static void run_handlers(void) {
  usleep(SETTLE_US);
  for (int i = 0; i < HANDLERS; ++i)
    send_and_wait(SIGUSR1);
  usleep(SETTLE_US);
}

static void *sends_then_posts(void *unused) {
  run_handlers();
  REQUIRE(!atomic_load(&returned));
  REQUIRE(sem_post(&sem) == 0);
  return unused;
}

static void *sends_ignored(void *unused) {
  static const int ignored[] = {SIGUSR1, SIGCHLD, SIGWINCH};
  usleep(SETTLE_US);
  for (int i = 0; i < 3; ++i) {
    REQUIRE(pthread_kill(waiter, ignored[i]) == 0);
    usleep(SETTLE_US);
  }
  REQUIRE(!atomic_load(&returned));
  REQUIRE(sem_post(&sem) == 0);
  return unused;
}

// The handler posts the semaphore its thread waits on. The wait still reports
// the handler and leaves the unit. A handler that runs before the wait begins
// lets it take the unit, so this waits until one interrupts it.
static void *waits_for_own_post(void *unused) {
  while (sem_wait(&sem) == 0)
    REQUIRE(sem_post(&prepared) == 0);
  REQUIRE(errno == EINTR);
  int value = -1;
  REQUIRE(sem_getvalue(&sem, &value) == 0);
  atomic_store(&returned, 1);
  REQUIRE(sem_post(&prepared) == 0);
  say("sem_wait EINTR, value %d\n", value);
  return unused;
}

static void *sends_posts(void *unused) {
  while (!atomic_load(&returned)) {
    usleep(SETTLE_US);
    REQUIRE(pthread_kill(waiter, SIGUSR2) == 0);
    wait_for(&prepared);
  }
  return unused;
}

// The first handler that interrupts a wait decides whether it goes on. One that
// runs inside that handler, or right after it, has no say.
static void on_usr1_raises(int signal) {
  (void)signal;
  REQUIRE(raise(SIGUSR2) == 0);
  atomic_fetch_add(&handled, 1);
}

static void run_nested(int blocked) {
  say("first restarts\n");
  install_blocking(SIGUSR1, on_usr1_raises, SA_RESTART, blocked);
  install(SIGUSR2, on_usr1, 0);
  run(waits_plain, sends_then_posts);
  say("second restarts\n");
  install_blocking(SIGUSR1, on_usr1_raises, 0, blocked);
  install(SIGUSR2, on_usr1, SA_RESTART);
  run(waits_plain, sends_until_returned);
}

// SIGUSR1's handler waits itself, and SIGUSR2 interrupts that wait. Each wait
// follows the handler that interrupted it. The waiter blocks SIGUSR2 outside
// that handler, so one sent too late for the inner wait can't end the outer.
static sem_t inner;
static atomic_int entered, left;
static const char *inner_outcome;

static void mask_usr2(int how) {
  sigset_t set;
  REQUIRE(sigemptyset(&set) == 0 && sigaddset(&set, SIGUSR2) == 0);
  REQUIRE(pthread_sigmask(how, &set, NULL) == 0);
}

static void on_usr1_waits(int signal) {
  (void)signal;
  mask_usr2(SIG_UNBLOCK);
  atomic_store(&entered, 1);
  inner_outcome = outcome(sem_wait(&inner));
  atomic_store(&left, 1);
}

static void *waits_around_handler(void *unused) {
  mask_usr2(SIG_BLOCK);
  const char *result = outcome(sem_wait(&sem));
  atomic_store(&returned, 1);
  say("inner %s, outer %s\n", inner_outcome, result);
  return unused;
}

// Whether the handler runs. It may not when the outer wait has just ended.
static int enter_handler(void) {
  REQUIRE(sem_init(&inner, 0, 0) == 0);
  atomic_store(&entered, 0);
  atomic_store(&left, 0);
  usleep(SETTLE_US);
  pthread_kill(waiter, SIGUSR1);
  while (!atomic_load(&entered) && !atomic_load(&returned))
    usleep(POLL_US);
  return atomic_load(&entered);
}

static void *interrupts_inner(void *unused) {
  REQUIRE(enter_handler());
  while (!atomic_load(&left)) {
    pthread_kill(waiter, SIGUSR2);
    usleep(POLL_US);
  }
  usleep(SETTLE_US);
  REQUIRE(!atomic_load(&returned));
  REQUIRE(sem_post(&sem) == 0);
  return unused;
}

// Runs the handler once. The unit also releases one that starts late.
static void restart_inner_once(void) {
  int runs = enter_handler();
  for (int i = 0; runs && i < HANDLERS; ++i)
    send_and_wait(SIGUSR2);
  REQUIRE(!runs || !atomic_load(&left));
  REQUIRE(sem_post(&inner) == 0);
  while (runs && !atomic_load(&left))
    usleep(POLL_US);
}

// Until the outer wait has ended: a handler that ran before it began had no say.
static void *restarts_inner(void *unused) {
  while (!atomic_load(&returned)) {
    restart_inner_once();
    usleep(SETTLE_US);
  }
  return unused;
}

static void run_inner(void) {
  install(SIGUSR1, on_usr1_waits, SA_RESTART);
  install(SIGUSR2, on_usr1, 0);
  run(waits_around_handler, interrupts_inner);
  install(SIGUSR1, on_usr1_waits, 0);
  install(SIGUSR2, on_usr1, SA_RESTART);
  run(waits_around_handler, restarts_inner);
}

// Main waits by polling where the platform offers that. A secondary thread runs
// no handler while it polls.
static void run_busy(void) {
#ifdef __wasm__
  __wasilibc_enable_futex_busywait_on_current_thread();
#endif
  install(SIGUSR1, on_usr1, 0);
  run_one(waits_plain, sends_until_returned, 1);
  run_one(waits_timed, sends_until_returned, 1);
  install(SIGUSR1, on_usr1, SA_RESTART);
  run_one(waits_plain, sends_then_posts, 1);
  run_one(waits_timed, sends_until_returned, 1);
}

static pthread_mutex_t mutex, held[2];
static pthread_cond_t cond[2];
static pthread_rwlock_t written[2];
static pthread_barrier_t barrier;
static pthread_t joined;
static sem_t ends_joined;
static int signaled[2];

static void *waits_to_end(void *unused) {
  wait_for(&ends_joined);
  return unused;
}

static void init_objects(void) {
  REQUIRE(pthread_mutex_init(&mutex, NULL) == 0);
  REQUIRE(pthread_barrier_init(&barrier, NULL, 2) == 0);
  REQUIRE(sem_init(&ends_joined, 0, 0) == 0);
  for (int i = 0; i < 2; ++i) {
    REQUIRE(pthread_mutex_init(&held[i], NULL) == 0);
    REQUIRE(pthread_cond_init(&cond[i], NULL) == 0);
    REQUIRE(pthread_rwlock_init(&written[i], NULL) == 0);
    signaled[i] = 0;
  }
}

static int wait_signaled(int i, const struct timespec *at) {
  int result = 0;
  REQUIRE(pthread_mutex_lock(&mutex) == 0);
  while (!signaled[i] && !result)
    result = at ? pthread_cond_timedwait(&cond[i], &mutex, at) : pthread_cond_wait(&cond[i], &mutex);
  REQUIRE(pthread_mutex_unlock(&mutex) == 0);
  return result;
}

static void *waits_on_objects(void *unused) {
  wait_for(&prepared);
  say("pthread_cond_wait %d\n", wait_signaled(0, NULL));
  wait_for(&prepared);
  say("pthread_cond_timedwait %d\n", wait_signaled(1, far()));
  wait_for(&prepared);
  say("pthread_mutex_lock %d\n", pthread_mutex_lock(&held[0]));
  wait_for(&prepared);
  say("pthread_mutex_timedlock %d\n", pthread_mutex_timedlock(&held[1], far()));
  wait_for(&prepared);
  say("pthread_rwlock_rdlock %d\n", pthread_rwlock_rdlock(&written[0]));
  wait_for(&prepared);
  say("pthread_rwlock_timedwrlock %d\n", pthread_rwlock_timedwrlock(&written[1], far()));
  wait_for(&prepared);
  int crossed = pthread_barrier_wait(&barrier);
  say("pthread_barrier_wait %d\n", crossed == PTHREAD_BARRIER_SERIAL_THREAD ? 0 : crossed);
  wait_for(&prepared);
  say("pthread_join %d\n", pthread_join(joined, NULL));
  return unused;
}

static void start_step(void) {
  REQUIRE(sem_post(&prepared) == 0);
  run_handlers();
}

static void *releases_objects(void *unused) {
  init_objects();
  for (int i = 0; i < 2; ++i) {
    REQUIRE(pthread_mutex_lock(&held[i]) == 0);
    REQUIRE(pthread_rwlock_wrlock(&written[i]) == 0);
  }
  joined = start(waits_to_end, NULL);
  for (int i = 0; i < 2; ++i) {
    start_step();
    REQUIRE(pthread_mutex_lock(&mutex) == 0);
    signaled[i] = 1;
    REQUIRE(pthread_cond_signal(&cond[i]) == 0);
    REQUIRE(pthread_mutex_unlock(&mutex) == 0);
  }
  for (int i = 0; i < 2; ++i) {
    start_step();
    REQUIRE(pthread_mutex_unlock(&held[i]) == 0);
  }
  for (int i = 0; i < 2; ++i) {
    start_step();
    REQUIRE(pthread_rwlock_unlock(&written[i]) == 0);
  }
  start_step();
  pthread_barrier_wait(&barrier);
  start_step();
  REQUIRE(sem_post(&ends_joined) == 0);
  return unused;
}

static void *waits_once(void *done) {
  int result = sem_wait(&sem);
  if (result != 0) REQUIRE(errno == EINTR);
  if (done) atomic_store((atomic_int *)done, 1);
  return result == 0 ? NULL : &sem;
}

// One post and one signal reach two waiters together. An interrupted waiter
// that the post also woke leaves the unit to the other one, which must wake.
// When the handler ran before the wait began and the other waiter took the
// unit, only a later signal ends the wait.
static void race(void) {
  REQUIRE(sem_init(&sem, 0, 0) == 0);
  for (int round = 0; round < RACE_ROUNDS; ++round) {
    atomic_store(&returned, 0);
    waiter = start(waits_once, &returned);
    pthread_t other = start(waits_once, NULL);
    usleep(POLL_US * (round % 3));
    pthread_kill(waiter, SIGUSR1);
    REQUIRE(sem_post(&sem) == 0);
    usleep(POLL_US);
    sends_until_returned(NULL);
    if (!join(waiter)) REQUIRE(sem_post(&sem) == 0);
    REQUIRE(join(other) == NULL);
  }
  say("every unit was taken\n");
}

int main(int argc, char **argv) {
  REQUIRE(argc == 2);
  const char *mode = argv[1];
  install(SIGUSR2, on_usr2, 0);
  if (!strcmp(mode, "ignored")) {
    install(SIGUSR1, SIG_IGN, 0);
    run(waits_plain, sends_ignored);
    run(waits_timed, sends_ignored);
    return 0;
  }
  if (!strcmp(mode, "restart")) {
    install(SIGUSR1, on_usr1, SA_RESTART);
    run(waits_plain, sends_then_posts);
    run(waits_timed, sends_until_returned);
    run(waits_long, sends_until_returned);
    return 0;
  }
  install(SIGUSR1, on_usr1, 0);
  if (!strcmp(mode, "interrupt")) {
    run(waits_plain, sends_until_returned);
    run(waits_timed, sends_until_returned);
  } else if (!strcmp(mode, "post")) {
    run(waits_for_own_post, sends_posts);
  } else if (!strcmp(mode, "objects")) {
    run(waits_on_objects, releases_objects);
  } else if (!strcmp(mode, "nested")) {
    run_nested(0);
  } else if (!strcmp(mode, "pending")) {
    run_nested(SIGUSR2);
  } else if (!strcmp(mode, "inner")) {
    run_inner();
  } else if (!strcmp(mode, "busy")) {
    run_busy();
  } else {
    REQUIRE(!strcmp(mode, "race"));
    race();
  }
  return 0;
}

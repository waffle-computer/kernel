// Process-directed signals in a threaded process: the one thread that does
// not block a signal runs its handler, a thread that unblocks a pending one
// takes it, and sigwaitinfo/sigtimedwait work on a thread other than main.
#include "fixture.h"
#include <semaphore.h>
#include <signal.h>
#include <string.h>
#include <time.h>

static sem_t ready, go, handled;
static pthread_t worker;
static atomic_int ran_on_worker = -1;

static void wait_for(sem_t *semaphore) {
  while (sem_wait(semaphore) != 0)
    REQUIRE(errno == EINTR);
}

static sigset_t usr1(void) {
  sigset_t set;
  REQUIRE(sigemptyset(&set) == 0);
  REQUIRE(sigaddset(&set, SIGUSR1) == 0);
  return set;
}

static void on_usr1(int signal) {
  (void)signal;
  atomic_store(&ran_on_worker, pthread_equal(pthread_self(), worker) != 0);
  REQUIRE(sem_post(&handled) == 0);
}

static void install(void) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = on_usr1;
  REQUIRE(sigemptyset(&action.sa_mask) == 0);
  REQUIRE(sigaction(SIGUSR1, &action, NULL) == 0);
}

static void block_in_main(void) {
  sigset_t set = usr1();
  REQUIRE(pthread_sigmask(SIG_BLOCK, &set, NULL) == 0);
}

static void report(void) {
  say("handled on %s\n", atomic_load(&ran_on_worker) == 1 ? "worker" : "main");
}

// The worker leaves SIGUSR1 unblocked and waits for its handler.
static void *unblocked(void *unused) {
  sigset_t set = usr1();
  REQUIRE(pthread_sigmask(SIG_UNBLOCK, &set, NULL) == 0);
  REQUIRE(sem_post(&ready) == 0);
  wait_for(&handled);
  return unused;
}

// The worker starts with SIGUSR1 blocked and unblocks it once it is pending.
static void *unblocks_later(void *unused) {
  REQUIRE(sem_post(&ready) == 0);
  wait_for(&go);
  REQUIRE(atomic_load(&ran_on_worker) == -1);
  sigset_t set = usr1();
  REQUIRE(pthread_sigmask(SIG_UNBLOCK, &set, NULL) == 0);
  REQUIRE(atomic_load(&ran_on_worker) == 1);
  wait_for(&handled);
  return unused;
}

// The worker waits for SIGUSR1 while every thread blocks it.
static void *waits(void *unused) {
  sigset_t set = usr1();
  struct timespec zero = {0, 0};
  REQUIRE(sigtimedwait(&set, NULL, &zero) == -1 && errno == EAGAIN);
  REQUIRE(sem_post(&ready) == 0);
  siginfo_t info;
  int signal = sigwaitinfo(&set, &info);
  REQUIRE(signal == SIGUSR1);
  say("worker waited for %d, code %d\n", signal, info.si_code);
  return unused;
}

// Sends SIGUSR1 to the process once the worker is ready. Only while every
// thread blocks it is it certain to be pending when main looks.
static void sent_to_process(void *(*entry)(void *), int all_block) {
  REQUIRE(sem_init(&ready, 0, 0) == 0);
  REQUIRE(sem_init(&go, 0, 0) == 0);
  REQUIRE(sem_init(&handled, 0, 0) == 0);
  worker = start(entry, NULL);
  wait_for(&ready);
  REQUIRE(kill(getpid(), SIGUSR1) == 0);
  if (all_block) {
    sigset_t pending;
    REQUIRE(sigpending(&pending) == 0);
    say("pending in main %d\n", sigismember(&pending, SIGUSR1));
  }
  REQUIRE(sem_post(&go) == 0);
  join(worker);
}

int main(int argc, char **argv) {
  REQUIRE(argc == 2);
  block_in_main();
  if (!strcmp(argv[1], "any")) {
    install();
    sent_to_process(unblocked, 0);
    report();
    return 0;
  }
  if (!strcmp(argv[1], "unblock")) {
    install();
    sent_to_process(unblocks_later, 1);
    report();
    return 0;
  }
  REQUIRE(!strcmp(argv[1], "wait"));
  sent_to_process(waits, 0);
  return 0;
}

/*
 * A thread gets a signal from another one, and its handler calls `raise`. The C library has one lock for each thread that
 * both calls take, so the handler often has to wait for whoever sent its signal.
 */
#include "common.h"
#include <pthread.h>
#include <semaphore.h>
#include <signal.h>

/* It sends for some seconds, or until there were so many, because machines differ in how fast they do it. */
enum { SEND_MS = 15000, MOST = 30000 };
static atomic_int outside, inside;
static sem_t never;

static void on_inner(int signal) { inside++; }
static void on_outer(int signal) {
  raise(SIGUSR2);
  outside++;
}
static void *waits(void *arg) {
  while (sem_wait(&never) != 0) continue;
  return arg;
}
/* Waits without a call that sleeps, so the next signal comes as soon as it can. */
static int comes_to(int wanted) {
  for (int64_t end = now_ms() + PATIENCE_MS; outside < wanted;)
    if (now_ms() > end) return 0;
  return 1;
}

int main(void) {
  begin();
  sem_init(&never, 0, 0);
  signal(SIGUSR1, on_outer);
  signal(SIGUSR2, on_inner);
  pthread_t thread = start(waits, NULL);
  int sent = 0, come = 1;
  for (int64_t end = now_ms() + SEND_MS; come && sent < MOST && now_ms() < end;) {
    must(-pthread_kill(thread, SIGUSR1), "pthread_kill");
    come = comes_to(++sent);
  }
  printf("each handler came to its end: %d, and each raised its own signal: %d\n", come, inside == sent);
  if (!come) printf("it waits in number %d\n", sent);
  fflush(stdout);
  _exit(!come);
}

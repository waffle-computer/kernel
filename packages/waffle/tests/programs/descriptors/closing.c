/* close and dup2 of one thread while a signal, a fork or a cancellation comes. Nothing may hang, and no call may fail. */
#include "common.h"
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>

enum { MINE = 40, ITS_OWN, THE_HANDLERS, ROUNDS = 200, FORKS = 40, THREADS = 60 };
static int file;
static atomic_int is_over, wrong, passes, handled;

static void use(int number) {
  if (dup2(file, number) != number) wrong++;
  if (close(number)) wrong++;
}
static void *uses(void *arg) {
  while (!is_over) {
    use(ITS_OWN);
    passes++;
  }
  return NULL;
}
static void on_signal(int signal) {
  use(THE_HANDLERS);
  handled++;
}
static pthread_t started_thread(void) {
  pthread_t thread;
  int before = passes;
  errno = pthread_create(&thread, NULL, uses, NULL);
  if (errno) give_up("pthread_create");
  while (passes == before) sched_yield();
  return thread;
}
static void end(pthread_t thread) {
  is_over = 1;
  pthread_join(thread, NULL);
}

static void signals(void) {
  signal(SIGUSR1, on_signal);
  pthread_t thread = started_thread();
  for (int i = 0; i < ROUNDS; i++) {
    pthread_kill(thread, SIGUSR1);
    while (handled <= i) use(MINE);
  }
  end(thread);
  printf("handled %d, wrong %d\n", handled, wrong);
}

/* The child has a second thread too, because the locks of a C library are only taken when there are two. */
static void forks(void) {
  pthread_t thread = started_thread();
  int right = 0;
  for (int i = 0; i < FORKS; i++) {
    pid_t child = checked(fork());
    if (child == 0) {
      alarm(PATIENCE_MS / 1000);
      wrong = 0;
      pthread_t second = started_thread();
      for (int turn = 0; turn < 3; turn++) use(MINE);
      end(second);
      _exit(wrong);
    }
    int status = -1;
    waitpid(child, &status, 0);
    right += status == 0;
  }
  end(thread);
  printf("children that end well: %d, wrong %d\n", right, wrong);
}

static void cancels(void) {
  int canceled = 0;
  for (int i = 0; i < THREADS; i++) {
    pthread_t thread = started_thread();
    for (int turn = 0; turn < i % 4; turn++) use(MINE);
    pthread_cancel(thread);
    void *result = NULL;
    pthread_join(thread, &result);
    canceled += result == PTHREAD_CANCELED;
    use(MINE);
  }
  printf("canceled %d, wrong %d\n", canceled, wrong);
}

int main(int argc, char **argv) {
  begin();
  if (argc != 2) return 2;
  need(file = open("file", O_RDWR | O_CREAT, 0600), "open");
  if (!strcmp(argv[1], "signals")) signals();
  if (!strcmp(argv[1], "forks")) forks();
  if (!strcmp(argv[1], "cancels")) cancels();
  return 0;
}

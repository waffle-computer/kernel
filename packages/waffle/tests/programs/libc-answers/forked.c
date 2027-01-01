/* The handlers and the child run on the calling thread, each in its own copy after the split. */
#include <pthread.h>
#include "../processes/common.h"
#ifdef __wasm__
#include <wasi/waffle_fork_call.h>
#else
#include "../kernel-fork-call.h"
#endif

static _Thread_local char trace[4];

static void prepare(void) { trace[1] = '+'; }
static void parent(void) { trace[2] = 'P'; }
static void child(void) { trace[2] = 'C'; }

static int report(void *argument) {
  int *fd = argument;
  return write(*fd, trace, sizeof trace) == sizeof trace ? 7 : FAULT;
}

static void *launch(void *unused) {
  int line[2];
  two_ends(line);
  trace[0] = 'T';
#ifdef __wasm__
  pid_t pid = checked(__waffle_fork_call(report, &line[1]));
#else
  pid_t pid = checked(fork_call(report, &line[1]));
#endif
  close(line[1]);
  char message[sizeof trace];
  if (read(line[0], message, sizeof message) != sizeof message) give_up("read");
  close(line[0]);
  printf("child: %.3s, %s, parent: %s\n", message, end_of(pid), trace);
  return unused;
}

int main(void) {
  pthread_t thread;
  trace[0] = 'M';
  if (pthread_atfork(prepare, parent, child) || pthread_create(&thread, NULL, launch, NULL)) return 1;
  if (pthread_join(thread, NULL)) return 2;
  printf("main: %s\n", trace);
  return 0;
}

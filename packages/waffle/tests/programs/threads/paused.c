/* A thread sleeps on a word of memory while its process is stopped and continued, or gets signals that do nothing. */
#include "common.h"
#include "futex.h"
#include <pthread.h>
#include <signal.h>

static int up[2], down[2];

/* The child says `b` when its thread sleeps, `w` when that wakes, and wakes it itself when it hears so. */
static void *listens(void *arg) {
  if (hear(down[0]) != 'w') _exit(1);
  tell(up[1], wake_one(arg) == 1 ? 'n' : '?');
  return NULL;
}
static void sleeper_process(int is_wide) {
  signal(SIGUSR1, SIG_IGN);
  sigset_t blocked;
  sigemptyset(&blocked);
  sigaddset(&blocked, SIGUSR2);
  pthread_sigmask(SIG_BLOCK, &blocked, NULL);
  static struct sleeper sleeper;
  sleeper.is_wide = is_wide;
  sleeper.ns = FOREVER;
  begin_sleep(&sleeper);
  rest(AT_REST_MS);
  pthread_t listener = start(listens, &sleeper);
  tell(up[1], 'b');
  pthread_join(sleeper.thread, NULL);
  tell(up[1], sleeper.answer == WOKEN ? 'w' : '?');
  pthread_join(listener, NULL);
  sigset_t waiting;
  sigpending(&waiting);
  _exit(sigismember(&waiting, SIGUSR2) ? 5 : 0);
}
static const char *change_of(pid_t child, int options) {
  int status = 0;
  if (waitpid(child, &status, options) != child) return error_name(errno);
  if (WIFSTOPPED(status)) return "stopped";
  return WIFCONTINUED(status) ? "continued" : "ended";
}

int main(int count, char **args) {
  begin();
  int is_wide = strcmp(args[1], "64") == 0;
  must(pipe(up), "pipe");
  must(pipe(down), "pipe");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    close(up[0]);
    close(down[1]);
    sleeper_process(is_wide);
  }
  close(up[1]);
  close(down[0]);
  printf("it begins: %c, ", hear(up[0]));
  for (int at = 0; at < 2; at++) {
    send_to(child, SIGSTOP);
    printf("%s, ", change_of(child, WUNTRACED));
    send_to(child, SIGCONT);
    printf("%s, ", change_of(child, WCONTINUED));
  }
  send_to(child, SIGUSR1);
  send_to(child, SIGUSR2);
  printf("it still sleeps: %d\n", !comes(up[0], AT_REST_MS));
  tell(down[1], 'w');
  int first = hear(up[0]), second = hear(up[0]);
  printf("then it is woken: %d, with the blocked signal left: %s\n", first + second == 'n' + 'w', end_of(child));
  return 0;
}

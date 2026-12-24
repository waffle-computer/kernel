/* The first thread has ended, and another one goes on: it starts programs and hears of their end. */
#include <pthread.h>
#include "common.h"
#include <signal.h>
#include <spawn.h>

extern char **environ;
static pthread_t leader;
static volatile sig_atomic_t children;

static void on_child(int signal) {
  (void)signal;
  children++;
}
static void inherits(char **args) {
  sigset_t mask;
  struct sigaction action;
  sigprocmask(SIG_SETMASK, NULL, &mask);
  sigaction(SIGINT, NULL, &action);
  printf("%s: blocks SIGUSR2 %d, SIGUSR1 %d, ignores SIGINT %d\n", args[0], sigismember(&mask, SIGUSR2),
         sigismember(&mask, SIGUSR1), action.sa_handler == SIG_IGN);
  _exit(4);
}
static void *second(void *unused) {
  (void)unused;
  printf("the first thread is over: %d\n", pthread_join(leader, NULL) == 0);
  char *command[] = {"leader-ended", "inherits", "spawned", NULL};
  pid_t child;
  started(posix_spawn(&child, path_of("leader-ended"), NULL, NULL, command, environ));
  printf("%s\n", end_of(child));
  posix_spawnattr_t attributes;
  sigset_t other;
  sigemptyset(&other);
  sigaddset(&other, SIGUSR1);
  posix_spawnattr_init(&attributes);
  posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSIGMASK);
  posix_spawnattr_setsigmask(&attributes, &other);
  command[2] = "with another mask";
  started(posix_spawn(&child, path_of("leader-ended"), NULL, &attributes, command, environ));
  printf("%s\n", end_of(child));
  for (int waited = 0; waited < PATIENCE_MS && children == 0; waited++) rest(1);
  printf("the thread hears of its children: %d\n", children > 0);
  signal(SIGCHLD, SIG_IGN);
  command[2] = "spawned";
  started(posix_spawn(&child, path_of("leader-ended"), NULL, NULL, command, environ));
  printf("nobody asks for this one: %s\n", end_of(child));
  exit(5);
}
static void alone(char **args) {
  (void)args;
  pthread_t thread;
  struct sigaction action = {.sa_handler = on_child, .sa_flags = SA_RESTART};
  sigaction(SIGCHLD, &action, NULL);
  signal(SIGINT, SIG_IGN);
  sigset_t mask;
  sigemptyset(&mask);
  sigaddset(&mask, SIGUSR2);
  pthread_sigmask(SIG_BLOCK, &mask, NULL);
  leader = pthread_self();
  if (pthread_create(&thread, NULL, second, NULL) != 0) _exit(1);
  pthread_exit(NULL);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"inherits", inherits}, {"alone", alone}, {0}}, args);
}

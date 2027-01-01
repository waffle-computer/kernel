/* What a child has of the signals of its parent, and which of those that come meanwhile it gets. */
#include "common.h"
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#ifdef __linux__
#include <sys/syscall.h>
#endif

enum { ROUNDS = 100 };
#define SELF "/tests/fork-calls/signals"
extern char **environ;

static volatile sig_atomic_t handled;
static void count(int signal) { handled++; }
static sigset_t set_of(int signal) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, signal);
  return set;
}
static void change(int how, int signal) {
  sigset_t set = set_of(signal);
  pthread_sigmask(how, &set, NULL);
}

static void say(const char *who) {
  struct sigaction one, other;
  sigset_t mask, pending;
  sigaction(SIGUSR1, NULL, &one);
  sigaction(SIGTTIN, NULL, &other);
  pthread_sigmask(SIG_BLOCK, NULL, &mask);
  sigpending(&pending);
  dprintf(1, "%s: handler %d, SIGTTIN ignored %d, blocked %d %d, pending %d %d\n", who, one.sa_handler == count,
          other.sa_handler == SIG_IGN, sigismember(&mask, SIGUSR1), sigismember(&mask, SIGUSR2),
          sigismember(&pending, SIGUSR1), sigismember(&pending, SIGUSR2));
}
static int has(void *unused) {
  (void)unused;
  say("its child");
  change(SIG_UNBLOCK, SIGUSR1);
  change(SIG_UNBLOCK, SIGUSR2);
  int before = handled;
  raise(SIGUSR1);
  dprintf(1, "a handler ran %d times, then %d\n", before, (int)handled);
  signal(SIGUSR1, SIG_DFL);
  return RIGHT;
}
static void has_child(const char *who) {
  int right = is_right(child_of(has, NULL));
  say(who);
  printf("the child was right: %d\n", right);
}
/* Its mask is its own, and one of the signals waits for it alone. */
static void *in_thread(void *unused) {
  (void)unused;
  change(SIG_BLOCK, SIGUSR2);
  pthread_kill(pthread_self(), SIGUSR2);
  has_child("the thread");
  return NULL;
}
static void inherited(char **args) {
  (void)args;
  signal(SIGUSR1, count);
  signal(SIGUSR2, count);
  signal(SIGTTIN, SIG_IGN);
  change(SIG_BLOCK, SIGUSR1);
  raise(SIGUSR1);
  kill(getpid(), SIGUSR1);
  has_child("the parent");
  pthread_join(start(in_thread, NULL), NULL);
  say("the parent");
}

/* Once `gate` is shut, the signal of this round has been sent. */
static int hears(void *given) {
  int *gate = given;
  close(gate[1]);
  hear(gate[0]);
  return handled == 1 ? RIGHT : FAULT;
}
static pid_t begin_child(int *gate) {
#ifdef __linux__
  /* Its C library holds all signals back around `fork`, and the child would hear nothing of one that comes then. */
  pid_t child = (pid_t)syscall(SYS_clone, SIGCHLD, 0, 0, 0, 0);
  if (child == 0) _exit(hears(gate));
  return checked(child);
#else
  return child_of(hears, gate);
#endif
}
/* Tells its whole group each time that it gets a word. */
static void sends(char **args) {
  int go = atoi(args[0]), sent = atoi(args[1]);
  signal(SIGUSR1, SIG_IGN);
  tell(sent, 'r');
  while (hear(go) != 0) {
    kill(0, SIGUSR1);
    tell(sent, 's');
  }
}
static void start_sender(int *go, int *sent) {
  char ends[2][12];
  char *args[] = {"signals", "sends", ends[0], ends[1], NULL};
  snprintf(ends[0], sizeof ends[0], "%d", go[0]);
  snprintf(ends[1], sizeof ends[1], "%d", sent[1]);
  pid_t sender;
  /* Or it would never hear the end of this program. */
  fcntl(go[1], F_SETFD, FD_CLOEXEC);
  /* A browser runs it beside this program, and not in turns with it, when it looks like a job in the background. */
  signal(SIGINT, SIG_IGN);
  started(posix_spawn(&sender, SELF, NULL, NULL, args, environ));
  signal(SIGINT, SIG_DFL);
  close(go[0]);
  expect(sent[0], 'r');
}
static void meanwhile(char **args) {
  (void)args;
  int go[2], sent[2], right = 0, once = 0;
  /* The signals are for this program alone, and not for whoever has started it. */
  if (getpgrp() != getpid()) must(setpgid(0, 0), "setpgid");
  signal(SIGUSR1, count);
  two_ends(go);
  two_ends(sent);
  start_sender(go, sent);
  for (int round = 0; round < ROUNDS; round++) {
    int gate[2];
    two_ends(gate);
    handled = 0;
    tell(go[1], 'g');
    pid_t child = begin_child(gate);
    close(gate[0]);
    expect(sent[0], 's');
    close(gate[1]);
    right += is_right(child);
    once += handled == 1;
  }
  printf("%d of %d children and their parent %d times got it once\n", right, ROUNDS, once);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"inherited", inherited}, {"meanwhile", meanwhile}, {"sends", sends}, {0}}, args);
}

/*
 * Which pending signals a program gets when it lets them through, in which order, and which are dropped. The argument is
 * the scene.
 */
#include "common.h"
#include <signal.h>

enum { MOST = 16 };
static volatile sig_atomic_t count;
static volatile sig_atomic_t got[MOST];
static void record(int signal) {
  if (count < MOST) got[count] = signal;
  count++;
}

static void block(int first, int second) {
  sigset_t set = both_of(first, second);
  sigprocmask(SIG_BLOCK, &set, NULL);
}
/* Lets everything through, and says what came. */
static void deliver(const char *what) {
  sigset_t none;
  sigemptyset(&none);
  count = 0;
  sigprocmask(SIG_SETMASK, &none, NULL);
  printf("%s:", what);
  for (int at = 0; at < count; at++) printf(" %d", (int)got[at]);
  puts(count == 0 ? " nothing" : "");
}
static void send_both(int signal) {
  raise(signal);
  kill(getpid(), signal);
}

static void in_order(void) {
  const int sent[] = {SIGTERM, SIGINT, SIGPIPE, SIGINT, SIGTERM};
  sigset_t set = both_of(SIGTERM, SIGINT);
  sigaddset(&set, SIGPIPE);
  sigprocmask(SIG_BLOCK, &set, NULL);
  for (int at = 0; at < 5; at++) {
    handle(sent[at], record, 1, 0);
    kill(getpid(), sent[at]);
  }
  deliver("the lowest first, and each once");
}
static void faults_first(void) {
  handle(SIGHUP, record, 1, 0);
  handle(SIGSYS, record, 1, 0);
  block(SIGHUP, SIGSYS);
  kill(getpid(), SIGHUP);
  kill(getpid(), SIGSYS);
  deliver("both have a handler");
}
static void own_first(void) {
  handle(SIGHUP, record, 1, 0);
  handle(SIGTERM, record, 1, 0);
  block(SIGHUP, SIGTERM);
  kill(getpid(), SIGHUP);
  raise(SIGTERM);
  deliver("the second one to itself");
}
static void two_sets(void) {
  handle(SIGUSR1, record, 1, 0);
  block(SIGUSR1, SIGUSR1);
  send_both(SIGUSR1);
  send_both(SIGUSR1);
  deliver("one for the thread and one for the process");
}
static void ignored_while_blocked(void) {
  handle(SIGUSR1, record, 1, 0);
  block(SIGUSR1, SIGUSR1);
  send_both(SIGUSR1);
  printf("pending %d", is_pending(SIGUSR1));
  signal(SIGUSR1, SIG_IGN);
  printf(", then ignored %d\n", is_pending(SIGUSR1));
  handle(SIGUSR1, record, 1, 0);
  deliver("ignoring a blocked signal drops both");
}
static void unblocked_while_ignored(void) {
  signal(SIGUSR1, SIG_IGN);
  block(SIGUSR1, SIGUSR1);
  send_both(SIGUSR1);
  printf("ignored but blocked: pending %d\n", is_pending(SIGUSR1));
  deliver("unblocking an ignored signal");
  block(SIGUSR1, SIGUSR1);
  printf("pending %d\n", is_pending(SIGUSR1));
  handle(SIGUSR1, record, 1, 0);
  deliver("and a later handler sees");
}
/* The default of these is to do nothing. */
static void back_to_default(void) {
  const int quiet[] = {SIGCHLD, SIGCONT, SIGURG, SIGWINCH};
  for (int at = 0; at < 4; at++) {
    handle(quiet[at], record, 1, 0);
    block(quiet[at], quiet[at]);
    send_both(quiet[at]);
    signal(quiet[at], SIG_DFL);
    printf("%d after its default is back: pending %d\n", quiet[at], is_pending(quiet[at]));
    handle(quiet[at], record, 1, 0);
    deliver("then");
  }
}
static void from_handler_to_default(void) {
  pid_t child = checked(fork());
  if (child == 0) {
    handle(SIGTERM, record, 1, 0);
    block(SIGTERM, SIGTERM);
    kill(getpid(), SIGTERM);
    signal(SIGTERM, SIG_DFL);
    printf("a default that ends keeps it: pending %d\n", is_pending(SIGTERM));
    deliver("not reached");
    _exit(0);
  }
  puts(news_of(child));
}

/* A handler for one time. The second signal finds the default. */
static void once(void) {
  pid_t child = checked(fork());
  if (child == 0) {
    handle(SIGUSR1, record, 1, SA_RESETHAND);
    block(SIGUSR1, SIGUSR1);
    raise(SIGUSR1);
    deliver("the first one");
    raise(SIGUSR1);
    _exit(0);
  }
  printf("the second one: %s\n", news_of(child));
}
static void say_mask(const char *what, int result) {
  sigset_t now;
  int error = errno;
  sigprocmask(SIG_BLOCK, NULL, &now);
  printf("%s: %s, blocked:", what, result == 0 ? "done" : error_name(error));
  const int asked[] = {SIGINT, SIGQUIT, SIGKILL, SIGSTOP};
  for (int at = 0; at < 4; at++) printf(" %d", sigismember(&now, asked[at]));
  puts("");
}
static void change_mask(void) {
  sigset_t all, one = set_of(SIGINT), other = set_of(SIGQUIT);
  sigfillset(&all);
  say_mask("all of INT, QUIT, KILL and STOP", sigprocmask(SIG_SETMASK, &all, NULL));
  say_mask("without INT", sigprocmask(SIG_UNBLOCK, &one, NULL));
  say_mask("INT too", sigprocmask(SIG_BLOCK, &one, NULL));
  say_mask("only QUIT", sigprocmask(SIG_SETMASK, &other, NULL));
  say_mask("a change that isn't there", sigprocmask(77, &one, NULL));
}

static const struct {
  const char *name;
  void (*run)(void);
} scenes[] = {
    {"order", in_order},
    {"faults", faults_first},
    {"own", own_first},
    {"two-sets", two_sets},
    {"ignore", ignored_while_blocked},
    {"unblock", unblocked_while_ignored},
    {"default", back_to_default},
    {"keep", from_handler_to_default},
    {"once", once},
    {"mask", change_mask},
};

int main(int amount, char **args) {
  begin();
  for (size_t at = 0; at < sizeof scenes / sizeof *scenes; at++)
    if (strcmp(args[1], scenes[at].name) == 0) scenes[at].run();
  return 0;
}

/*
 * A child of `vfork` has the memory of its parent, and yet its signal actions are its own. The C library keeps them in memory.
 * An interactive shell resets its signals in the child before it starts a command.
 */
#include "common.h"

enum end { EXITS, STARTS, FINDS_NOTHING, IS_KILLED, ENDS };
static const char *const ends[ENDS] = {"it exits", "it starts a program", "it finds no program", "it is killed"};
static char *self;

static volatile sig_atomic_t heard, heard_by_child;
static void count(int signal) { heard++; }
static void count_in_child(int signal) { heard_by_child++; }

static void end_as(enum end end) {
  if (end == STARTS) execl(path_of(self), self, "nothing", NULL);
  if (end == FINDS_NOTHING) execl("/nothing", "nothing", NULL);
  if (end == IS_KILLED) kill(getpid(), SIGKILL);
  _exit(end == STARTS ? 1 : 0);
}
static int is_ignored(int signal) {
  struct sigaction action;
  sigaction(signal, NULL, &action);
  return action.sa_handler == SIG_IGN;
}

/* What the child sets, its parent hasn't set. */
static void ended(enum end end) {
  heard = 0;
  signal(SIGINT, count);
  signal(SIGTERM, SIG_IGN);
  pid_t child = checked(vfork());
  if (child == 0) {
    signal(SIGINT, SIG_DFL);
    signal(SIGTERM, count_in_child);
    end_as(end);
  }
  const char *news = news_of(child);
  raise(SIGINT);
  printf("%s: %s, its parent's handler ran %d time, SIGTERM is ignored: %d\n", ends[end], news, (int)heard, is_ignored(SIGTERM));
}
static void nested(void) {
  heard = heard_by_child = 0;
  signal(SIGINT, count);
  pid_t child = checked(vfork());
  if (child == 0) {
    signal(SIGINT, count_in_child);
    pid_t inner = checked(vfork());
    if (inner == 0) {
      signal(SIGINT, SIG_DFL);
      _exit(0);
    }
    news_of(inner);
    raise(SIGINT);
    _exit(0);
  }
  const char *news = news_of(child);
  raise(SIGINT);
  printf("a child with a child: %s, its handler ran %d time, its parent's %d\n", news, (int)heard_by_child, (int)heard);
}

int main(int length, char **args) {
  if (length > 1) return 0;
  self = args[0];
  begin();
  for (enum end end = EXITS; end < ENDS; end++) ended(end);
  nested();
  return 0;
}

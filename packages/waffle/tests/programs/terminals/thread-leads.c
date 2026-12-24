/*
 * The leader of a session has threads, and alone has both ends of its terminal. When it ends or runs another program, the end
 * that types goes, and the leader gets SIGHUP for that. One thread never leaves by itself, so the one that acts is always first.
 */
#include "common.h"
#include <pthread.h>
#include <stdatomic.h>

enum { STATUS = 7 };
static pid_t copy(void) { return fork(); }
static char *program;
static void (*acts)(void);
static atomic_int is_there;

static void *stays(void *none) {
  is_there = 1;
  for (;;) pause();
  return NULL;
}
static void *act(void *none) {
  acts();
  return NULL;
}
static void leads(void) {
  if (setsid() < 0 || ioctl(slave, TIOCSCTTY, 0) != 0) give_up("a new session");
}
static void first_acts(void) {
  leads();
  pthread_t other;
  if (pthread_create(&other, NULL, stays, NULL) != 0) give_up("pthread_create");
  while (!is_there) rest(1);
  acts();
}
static void other_acts(void) {
  leads();
  pthread_t other;
  if (pthread_create(&other, NULL, act, NULL) != 0) give_up("pthread_create");
  stays(NULL);
}
/* Nobody but the leader has the terminal by the time it begins. */
static void as_leader(const char *who, void (*work)(void)) {
  open_pair();
  lends_master = waits_for_front = 1;
  struct job leader = start(work, SAME_GROUP);
  close_pair();
  tell(leader);
  const char *end = end_of(leader);
  printf("%s: %s\n", who, end);
}
static void each(void (*what)(void)) {
  acts = what;
  as_leader("the first thread", first_acts);
  as_leader("another thread", other_acts);
}

static void ends(void) { _exit(STATUS); }
static void end(void) { each(ends); }

static void runs(void) {
  fcntl(master, F_SETFD, FD_CLOEXEC);
  execl(program, program, "next", NULL);
  give_up("exec");
}
static void ignores(void) {
  signal(SIGHUP, SIG_IGN);
  runs();
}
static void blocks(void) {
  sigset_t set = set_of(SIGHUP);
  pthread_sigmask(SIG_BLOCK, &set, NULL);
  runs();
}
static void next(void) {
  printf("the next program runs, SIGHUP waits: %d\n", is_pending(SIGHUP));
  fflush(stdout);
  _exit(STATUS);
}
static void exec_ended(void) { each(runs); }
static void exec_ignores(void) { each(ignores); }
static void exec_blocks(void) { each(blocks); }

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"end", end}, {"exec", exec_ended}, {"exec-ignores", exec_ignores}, {"exec-blocks", exec_blocks}, {"next", next}, {0},
  };
  program = path_of(args[0]);
  return play(count, args, scenes);
}

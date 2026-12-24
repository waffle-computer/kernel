/* A signal comes while a process reads a line. */
#include "common.h"

static pid_t copy(void) { return fork(); }

static int runs;
static void on_usr1(int signal) { runs++; }
static void on_usr1_loud(int signal) { say("handler"); }
static const char *how_often(void) {
  char *line = text();
  snprintf(line, TEXT_BYTES, "handler %d", runs);
  return line;
}

/* Both come at once. Neither is lost: a read that ended with EINTR leaves the line to the next one. */
enum { TIMES = 50 };
static void reads_both(void) {
  handle(SIGUSR1, on_usr1, 0);
  for (int at = 0; at < TIMES; at++) {
    runs = 0;
    say("reads");
    const char *line = got(slave);
    if (strcmp(line, "EINTR") == 0) line = got(slave);
    while (runs == 0) rest(1);
    say(strcmp(line, "\"a\\n\"") == 0 && runs == 1 ? "both" : line);
  }
}
static void together(void) {
  open_pair();
  local_modes(slave, 0, ECHO);
  struct job job = start(reads_both, SAME_GROUP);
  int both = 0;
  for (int at = 0; at < TIMES; at++) {
    until_in(job, "reads");
    if (at % 2) send_to(job.pid, SIGUSR1);
    put(master, "a\n");
    if (at % 2 == 0) send_to(job.pid, SIGUSR1);
    const char *line = said(job);
    if (strcmp(line, "both") == 0) both++;
    else printf("%d: %s\n", at, line);
  }
  printf("both came %d times\n", both);
  puts(end_of(job));
}

static int flags;
static void reads_once(void) {
  handle(SIGUSR1, on_usr1_loud, flags);
  say("reads");
  say(got(slave));
}
static void only_a_signal(int restart) {
  open_pair();
  flags = restart;
  struct job job = start(reads_once, SAME_GROUP);
  until_in(job, "reads");
  send_to(job.pid, SIGUSR1);
  printf("%s", said(job));
  if (restart) {
    printf(", then %s\n", murmur(job));
    put(master, "a\n");
    printf("then");
  }
  printf(" %s\n", said(job));
  puts(end_of(job));
}
static void ends_it(void) { only_a_signal(0); }
static void goes_on(void) { only_a_signal(SA_RESTART); }

/* A signal that is held back doesn't disturb the read, and comes when it is let through. */
static void reads_with_it_held(void) {
  handle(SIGUSR1, on_usr1, 0);
  hold(SIGUSR1);
  say("reads");
  say(got(slave));
  say(is_pending(SIGUSR1) ? "it waits" : "it doesn't wait");
  say(how_often());
  sigset_t only = set_of(SIGUSR1);
  sigprocmask(SIG_UNBLOCK, &only, NULL);
  say(how_often());
}
static void held(void) {
  open_pair();
  struct job job = start(reads_with_it_held, SAME_GROUP);
  until_in(job, "reads");
  send_to(job.pid, SIGUSR1);
  printf("%s\n", murmur(job));
  put(master, "a\n");
  for (int at = 0; at < 4; at++) puts(said(job));
  puts(end_of(job));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {{"together", together}, {"ends-it", ends_it}, {"goes-on", goes_on}, {"held", held}, {0}};
  return play(count, args, scenes);
}

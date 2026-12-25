/* The master closes: what those who wait get, and what can still be done with the terminal. */
#include "common.h"

static pid_t copy(void) { return fork(); }

static void reads(void) {
  say("reads");
  say(got(slave));
  hear();
  say(got(slave));
}
static void leave(void) {
  close(master);
  master = -1;
}
static void raw_reader(const char *typed, int least, int time) {
  open_pair();
  make_raw(slave, least, time);
  local_modes(slave, ECHO, 0);
  struct job job = start(reads, SAME_GROUP);
  until_in(job, "reads");
  if (*typed) type_echoed(typed);
  leave();
  const char *first = said(job);
  tell(job);
  printf("typed %s, MIN %d TIME %d: %s, then %s\n", quoted(typed, (ssize_t)strlen(typed)), least, time, first, said(job));
  end_of(job);
  close_pair();
}
/* A read that waits gets the bytes that weren't enough, or an error. The next one gets the end. */
static void waiting(void) {
  raw_reader("ab", 4, 0);
  raw_reader("ab", 4, 100);
  raw_reader("", 4, 0);
  raw_reader("", 1, 0);
  open_pair();
  struct job job = start(reads, SAME_GROUP);
  until_in(job, "reads");
  leave();
  const char *first = said(job);
  tell(job);
  printf("lines: %s, then %s\n", first, said(job));
  end_of(job);
}
/* Two who wait: one gets the bytes. */
static void two(void) {
  open_pair();
  make_raw(slave, 4, 0);
  local_modes(slave, ECHO, 0);
  struct job one = start(reads, SAME_GROUP), other = start(reads, SAME_GROUP);
  until_in(one, "reads");
  until_in(other, "reads");
  type_echoed("ab");
  leave();
  const char *first = said(one), *second = said(other);
  printf("one gets the bytes: %d\n", (strcmp(first, "\"ab\"") == 0) + (strcmp(second, "\"ab\"") == 0));
  printf("one gets an error: %d\n", (strcmp(first, "EIO") == 0) + (strcmp(second, "EIO") == 0));
  tell(one);
  tell(other);
  printf("then %s and %s\n", said(one), said(other));
  end_of(one);
  end_of(other);
}

/* The leader handles SIGHUP while it reads. The handler runs once, and the read still has its bytes. */
static volatile sig_atomic_t hups;
static void on_hup(int signal) { hups++; }
static void leader_reads(void) {
  setsid();
  ioctl(slave, TIOCSCTTY, 0);
  handle(SIGHUP, on_hup, SA_RESTART);
  say("reads");
  say(got(slave));
  /* The bytes may come before the signal. */
  for (int end = now_ms() + PATIENCE_MS; !hups && now_ms() < end;) rest(1);
  char line[32];
  snprintf(line, sizeof line, "SIGHUP %d", (int)hups);
  say(line);
  hear();
  say(got(slave));
}
static void with_handler(void) {
  open_pair();
  make_raw(slave, 4, 0);
  local_modes(slave, ECHO, 0);
  struct job job = start(leader_reads, SAME_GROUP);
  until_in(job, "reads");
  type_echoed("ab");
  leave();
  printf("%s", said(job));
  printf(", %s", said(job));
  tell(job);
  printf(", %s\n", said(job));
  puts(end_of(job));
}

/* What nobody had read is gone, and nearly nothing can be asked any more. */
static void afterwards(void) {
  open_pair();
  put(master, "line\n");
  events_of(slave, POLLIN, PATIENCE_MS);
  leave();
  struct termios modes = {0};
  struct winsize size = {0};
  pid_t group = getpgrp();
  printf("read %s, write %s\n", got(slave), put(slave, "x"));
  printf("TCGETS %s", did(tcgetattr(slave, &modes)));
  printf(", TCSETS %s", did(tcsetattr(slave, TCSANOW, &modes)));
  printf(", TIOCGWINSZ %s", did(ioctl(slave, TIOCGWINSZ, &size)));
  printf(", TIOCSWINSZ %s\n", did(ioctl(slave, TIOCSWINSZ, &size)));
  printf("TIOCGPGRP %s", did(ioctl(slave, TIOCGPGRP, &group)));
  printf(", TIOCSPGRP %s", did(ioctl(slave, TIOCSPGRP, &group)));
  printf(", TCFLSH %s", did(tcflush(slave, TCIFLUSH)));
  printf(", TCSBRK %s\n", did(tcdrain(slave)));
  int again = open(slave_name, O_RDWR | O_NOCTTY);
  printf("open %s\n", did(again));
}

/* It is no terminal any more. */
static void is_none(void) {
  open_pair();
  printf("before %d", isatty(slave));
  leave();
  printf(", after %d\n", isatty(slave));
}

/* A write that waits for room ends. */
static void writes(void) {
  static char many[200000];
  say("writes");
  ssize_t count = write(slave, many, sizeof many);
  if (count < 0) say(error_name(errno));
  else say(count < (ssize_t)sizeof many ? "a part" : "all");
  say(put(slave, "x"));
}
static void writer(void) {
  open_pair();
  make_raw(slave, 1, 0);
  struct job job = start(writes, SAME_GROUP);
  until_in(job, "writes");
  leave();
  const char *first = said(job);
  printf("some of it or an error: %d, then %s\n", strcmp(first, "a part") == 0 || strcmp(first, "EIO") == 0, said(job));
  puts(end_of(job));
}

/* The leader computes while its terminal hangs up. SIGHUP has ended it by its next call, so that call has no answer any more. */
enum { TIMES = 60, SPINS = 500 };
static void computes(void) {
  if (setsid() < 0 || ioctl(slave, TIOCSCTTY, 0) != 0) give_up("a new session");
  while (put(slave, "x")[0] == 'o')
    for (volatile int at = 0; at < SPINS; at++) continue;
  _exit(1);
}
static void computing(void) {
  int by_signal = 0;
  for (int at = 0; at < TIMES; at++) {
    open_pair();
    fflush(stdout);
    pid_t leader = checked(copy());
    if (leader == 0) {
      close(master);
      computes();
    }
    exactly(master, 100 + (size_t)at);
    close_pair();
    const char *news = news_with(leader, 0);
    if (strcmp(news, "ended by 1") == 0) by_signal++;
    else printf("%d: %s\n", at, news);
  }
  printf("ended by SIGHUP: %d\n", by_signal);
}

/* The other way round: with no slave open the master reads what is left, and then an error until somebody opens it again. */
static void slave_leaves(void) {
  open_pair();
  put(slave, "bye\n");
  close(slave);
  printf("%s", exactly(master, 5));
  printf(", then %s\n", got(master));
  slave = another_slave(O_RDWR);
  put(slave, "back\n");
  printf("%s\n", exactly(master, 6));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"waiting", waiting},       {"two", two},       {"with-handler", with_handler},
      {"afterwards", afterwards}, {"isatty", is_none}, {"writer", writer}, {"slave-leaves", slave_leaves},
      {"computing", computing},
      {0},
  };
  return play(count, args, scenes);
}

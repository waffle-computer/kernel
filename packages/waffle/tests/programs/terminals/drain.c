/* Calls that wait until output is written: what they wait for, and what not. */
#include "common.h"

static pid_t copy(void) { return fork(); }

static const struct {
  int how;
  const char *name;
} WAYS[] = {{TCSANOW, "TCSANOW"}, {TCSADRAIN, "TCSADRAIN"}, {TCSAFLUSH, "TCSAFLUSH"}};
enum { WAY_COUNT = 3, MANY = 200000, CALLS = 6 };

/* Output that nobody reads has been written, stopped or not. */
static void drains(void) {
  struct termios modes;
  for (int at = 0; at < 2; at++) {
    int fd = at ? master : slave;
    tcgetattr(fd, &modes);
    say(did(tcdrain(fd)));
    say(did(tcsetattr(fd, TCSADRAIN, &modes)));
    say(did(tcsetattr(fd, TCSAFLUSH, &modes)));
  }
}
static void unread(void) {
  open_pair();
  flow_keys(slave, 1);
  put(slave, "out");
  put(master, "in\n");
  rest(AT_REST_MS);
  int line[2];
  if (pipe(line) != 0) give_up("pipe");
  up = line[1];
  for (int stopped = 0; stopped < 2; stopped++) {
    if (stopped) put(master, "\023");
    if (stopped) rest(AT_REST_MS);
    drains();
    printf(stopped ? "stopped:" : "unread:");
    for (int at = 0; at < CALLS; at++) printf(" %s", line_within(line[0], PATIENCE_MS));
    puts("");
  }
  printf("the output is still there: %s\n", exactly(master, 3));
}

/* Somebody writes more than fits. The lines that are written show with which settings. */
static void on_usr1(int signal) {}
static void writes(void) {
  static char many[MANY];
  memset(many, '\n', sizeof many);
  handle(SIGUSR1, on_usr1, 0);
  say("writes");
  ssize_t count = write(slave, many, sizeof many);
  if (count < 0) say(error_name(errno));
  else say(count == MANY ? "all" : "a part");
}
static int how, by_master;
static void sets(void) {
  struct termios modes;
  handle(SIGUSR1, on_usr1, 0);
  tcgetattr(slave, &modes);
  modes.c_oflag &= ~OPOST;
  say("sets");
  say(did(tcsetattr(by_master ? master : slave, how, &modes)));
}
/* All that the writer has for it, and whatever comes after that. */
static void read_all(int *returns, int *ends) {
  static char bytes[4096];
  *returns = *ends = 0;
  while (poll(&(struct pollfd){master, POLLIN, 0}, 1, *ends < MANY ? PATIENCE_MS : QUIET_MS) > 0) {
    ssize_t count = read(master, bytes, sizeof bytes);
    if (count <= 0) break;
    for (ssize_t at = 0; at < count; at++) *(bytes[at] == '\r' ? returns : ends) += 1;
  }
}
static int has_opost(void) {
  struct termios modes;
  tcgetattr(slave, &modes);
  return (modes.c_oflag & OPOST) != 0;
}
static void open_quiet(void) {
  open_pair();
  local_modes(slave, 0, ECHO);
}
static void behind(void) {
  for (int at = 1; at < WAY_COUNT; at++) {
    open_quiet();
    struct job writer = start(writes, SAME_GROUP);
    until_in(writer, "writes");
    put(master, "in\n");
    until_holds(slave, 3);
    how = WAYS[at].how;
    struct job setter = start(sets, SAME_GROUP);
    until_in(setter, "sets");
    printf("%s: it says %s, still the old ones: %d\n", WAYS[at].name, murmur(setter), has_opost());
    int returns, ends;
    read_all(&returns, &ends);
    printf("the writer %s", said(writer));
    printf(", each line with the old ones: %d", returns == MANY && ends == MANY);
    printf(", then it says %s", said(setter));
    printf(", still the old ones: %d", has_opost());
    printf(", input %s\n", left_in(slave));
    end_of(writer);
    end_of(setter);
    close_pair();
  }
}
static void behind_a_writer(void) { behind(); }
static void master_behind_a_writer(void) {
  lends_master = by_master = 1;
  behind();
}
/* TCSANOW doesn't wait. */
static void now(void) {
  open_quiet();
  struct job writer = start(writes, SAME_GROUP);
  until_in(writer, "writes");
  how = TCSANOW;
  struct job setter = start(sets, SAME_GROUP);
  printf("%s", said(setter));
  printf(" %s", said(setter));
  printf(", still the old ones: %d\n", has_opost());
  printf("the writer says %s\n", murmur(writer));
  int returns, ends;
  read_all(&returns, &ends);
  printf("then %s, some lines with the new ones: %d\n", said(writer), returns < MANY && ends == MANY);
  end_of(writer);
  end_of(setter);
}
/* A writer that is gone, or was interrupted, holds nobody up. */
static void writer_leaves(void) {
  static const int signals[] = {SIGUSR1, SIGKILL};
  for (int at = 0; at < 2; at++) {
    open_quiet();
    struct job writer = start(writes, SAME_GROUP);
    until_in(writer, "writes");
    how = TCSADRAIN;
    struct job setter = start(sets, SAME_GROUP);
    until_in(setter, "sets");
    printf("it says %s", murmur(setter));
    send_to(writer.pid, signals[at]);
    printf(", after signal %d %s\n", signals[at], said(setter));
    end_of(writer);
    end_of(setter);
    close_pair();
  }
}
/* The master closes while both wait. Nobody is forgotten. */
static void hung_up(void) {
  open_quiet();
  struct job writer = start(writes, SAME_GROUP);
  until_in(writer, "writes");
  how = TCSADRAIN;
  struct job setter = start(sets, SAME_GROUP);
  until_in(setter, "sets");
  close(master);
  master = -1;
  const char *wrote = said(writer);
  printf("the writer ends: %d", strcmp(wrote, "a part") == 0 || strcmp(wrote, "EIO") == 0);
  const char *set = said(setter);
  printf(", the setter gets an answer: %d\n", strcmp(set, "ok") == 0 || strcmp(set, "EIO") == 0);
  puts(end_of(writer));
  puts(end_of(setter));
}

/* Two who wait both get their turn. */
static void two_setters(void) {
  open_quiet();
  struct job writer = start(writes, SAME_GROUP);
  until_in(writer, "writes");
  how = TCSADRAIN;
  struct job one = start(sets, SAME_GROUP), other = start(sets, SAME_GROUP);
  until_in(one, "sets");
  until_in(other, "sets");
  send_to(writer.pid, SIGKILL);
  end_of(writer);
  printf("%s", said(one));
  printf(", %s\n", said(other));
  end_of(one);
  end_of(other);
}
int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"unread", unread},   {"behind-a-writer", behind_a_writer}, {"master", master_behind_a_writer}, {"now", now}, {"writer-leaves", writer_leaves}, {"two-setters", two_setters},
      {"hung-up", hung_up}, {0},
  };
  return play(count, args, scenes);
}

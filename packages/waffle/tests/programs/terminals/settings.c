/* What a change of the settings does to input and output that is already there. */
#include "common.h"
#include <sys/epoll.h>

static pid_t copy(void) { return fork(); }

static const struct {
  int how;
  const char *name;
} WAYS[] = {{TCSANOW, "TCSANOW"}, {TCSADRAIN, "TCSADRAIN"}, {TCSAFLUSH, "TCSAFLUSH"}};
enum { WAY_COUNT = 3 };

/* Only TCSAFLUSH takes unread input away. None of them touches output. */
static void unread(void) {
  for (int at = 0; at < WAY_COUNT; at++) {
    struct termios modes;
    open_pair();
    local_modes(slave, 0, ECHO);
    put(slave, "out");
    put(master, "line\n");
    until_holds(slave, 5);
    tcgetattr(slave, &modes);
    printf("%s %s", WAYS[at].name, did(tcsetattr(slave, WAYS[at].how, &modes)));
    printf(", input %s", left_in(slave));
    printf(", output %s\n", exactly(master, 3));
    close_pair();
  }
}

/* A part of a line can be read as soon as the terminal has no lines any more. A watcher hears of that. */
static int edges(int epoll) {
  struct epoll_event event;
  return epoll_wait(epoll, &event, 1, 0) == 1 && (event.events & EPOLLIN);
}
static void became_readable(void) {
  open_pair();
  int epoll = epoll_create1(0);
  struct epoll_event event = {.events = EPOLLIN | EPOLLET};
  epoll_ctl(epoll, EPOLL_CTL_ADD, slave, &event);
  put(master, "ab");
  exactly(master, 2);
  rest(AT_REST_MS);
  printf("a part of a line: %d", edges(epoll));
  printf(", holds %d\n", count_in(slave));
  local_modes(slave, 0, ICANON);
  printf("without lines: %d", edges(epoll));
  printf(", holds %d\n", count_in(slave));
  printf("%s\n", got(slave));
  struct termios modes;
  put(master, "cd");
  exactly(master, 2);
  rest(AT_REST_MS);
  printf("more: %d\n", edges(epoll));
  tcgetattr(slave, &modes);
  tcsetattr(slave, TCSAFLUSH, &modes);
  printf("thrown away: %d", edges(epoll));
  printf(", %s\n", events_of(slave, POLLIN, 0));
}
/* A read that waits for a line gets the part of it, too. */
static void reads(void) {
  say("reads");
  say(got(slave));
}
static void while_reading(void) {
  open_pair();
  struct job job = start(reads, SAME_GROUP);
  until_in(job, "reads");
  put(master, "ab");
  exactly(master, 2);
  printf("a part of a line: %s\n", murmur(job));
  make_raw(slave, 1, 0);
  printf("without lines: %s\n", said(job));
  puts(end_of(job));
}

/* The interrupt key works while the settings change, once for each time it is typed. */
static int hits;
static void on_int(int signal) { hits++; }
static void changes_a_lot(void) {
  struct termios modes;
  handle(SIGINT, on_int, 0);
  tcgetattr(slave, &modes);
  write(slave, "out", 3);
  char line[16];
  for (int at = 0; at < WAY_COUNT; at++) {
    hits = 0;
    say("here");
    hear();
    int answer = tcsetattr(slave, WAYS[at].how, &modes);
    if (answer != 0 && errno == EINTR) answer = tcsetattr(slave, WAYS[at].how, &modes);
    for (int end = now_ms() + PATIENCE_MS; hits == 0 && now_ms() < end;) rest(1);
    snprintf(line, sizeof line, "%s %d", did(answer), hits);
    say(line);
  }
}
static void key_there(void) {
  struct job job = start_in_front(changes_a_lot);
  for (int at = 0; at < WAY_COUNT; at++) {
    said(job);
    put(master, "\003");
    tell(job);
    printf("%s: %s\n", WAYS[at].name, said(job));
  }
  puts(end_of(job));
}
static void key(void) { in_session(key_there); }

/* The settings belong to the terminal, and the master sees the same ones. */
static void of_the_terminal(void) {
  struct termios modes;
  open_pair();
  int other = another_slave(O_RDWR);
  local_modes(slave, 0, ECHO | ICANON);
  tcgetattr(other, &modes);
  printf("another open: echo %d, lines %d", (modes.c_lflag & ECHO) != 0, (modes.c_lflag & ICANON) != 0);
  tcgetattr(master, &modes);
  printf(", the master: echo %d, lines %d\n", (modes.c_lflag & ECHO) != 0, (modes.c_lflag & ICANON) != 0);
  local_modes(master, ECHO, 0);
  tcgetattr(slave, &modes);
  printf("set by the master: echo %d\n", (modes.c_lflag & ECHO) != 0);
  close(slave);
  close(other);
  slave = another_slave(O_RDWR);
  tcgetattr(slave, &modes);
  printf("opened again: echo %d, lines %d\n", (modes.c_lflag & ECHO) != 0, (modes.c_lflag & ICANON) != 0);
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"unread", unread}, {"readable", became_readable}, {"while-reading", while_reading}, {"key", key}, {"shared", of_the_terminal}, {0},
  };
  return play(count, args, scenes);
}

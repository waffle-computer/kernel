/* What wakes a poll of a terminal. */
#include "common.h"
#include <sys/epoll.h>

static pid_t copy(void) { return fork(); }

static void polls_for_input(void) {
  say("polls");
  say(events_of(slave, POLLIN, -1));
  say(got(slave));
}
/* A part of a line is no input, the whole line is, and the poll leaves it there. */
static void whole_line(void) {
  open_pair();
  struct job job = start(polls_for_input, SAME_GROUP);
  until_in(job, "polls");
  put(master, "ab");
  printf("for a part: %s\n", murmur(job));
  put(master, "c\n");
  printf("for the line: %s", said(job));
  printf(", %s\n", said(job));
  puts(end_of(job));
}
/* Without a least count and a time a read never waits, but there is still nothing to read. */
static void nothing_there(void) {
  open_pair();
  make_raw(slave, 0, 0);
  printf("read: %s", got(slave));
  printf(", poll: %s\n", events_of(slave, POLLIN, 0));
  struct job job = start(polls_for_input, SAME_GROUP);
  until_in(job, "polls");
  printf("it says %s\n", murmur(job));
  put(master, "a");
  printf("then %s", said(job));
  printf(", %s\n", said(job));
  puts(end_of(job));
}

/* A full terminal takes more once somebody reads. */
static int wanted;
static void polls_for_room(void) {
  say("polls");
  say(events_of(slave, wanted, -1));
}
static void room_for(int events) {
  open_pair();
  make_raw(slave, 1, 0);
  static char many[4096];
  int all = fill_up();
  printf("full: %s\n", events_of(slave, events, 0));
  wanted = events;
  struct job job = start(polls_for_room, SAME_GROUP);
  until_in(job, "polls");
  printf("it says %s\n", murmur(job));
  while (all > 0) {
    ssize_t count = read(master, many, sizeof many);
    if (count <= 0) break;
    all -= (int)count;
  }
  printf("read: %s\n", said(job));
  puts(end_of(job));
}
static void room(void) { room_for(POLLOUT); }
static void room_or_input(void) { room_for(POLLIN | POLLOUT); }

static int as_poll(uint32_t events) {
  return (events & EPOLLIN ? POLLIN : 0) | (events & EPOLLOUT ? POLLOUT : 0) |
         (events & EPOLLERR ? POLLERR : 0) | (events & EPOLLHUP ? POLLHUP : 0);
}
/* A watch for changes tells of each change once, also while there is still room. Else a program that prints would never sleep. */
static void told_once(int epoll, const char *change) {
  struct epoll_event event;
  int count = epoll_wait(epoll, &event, 1, PATIENCE_MS);
  printf("%s: %s", change, count == 1 ? names_of_events(as_poll(event.events)) : "nothing");
  printf(", again %d\n", epoll_wait(epoll, &event, 1, QUIET_MS));
}
static void changes(void) {
  open_pair();
  make_raw(slave, 1, 0);
  int epoll = epoll_create1(0);
  struct epoll_event event = {.events = EPOLLIN | EPOLLOUT | EPOLLET};
  if (epoll_ctl(epoll, EPOLL_CTL_ADD, slave, &event) != 0) give_up("epoll_ctl");
  told_once(epoll, "new");
  put(slave, "x");
  told_once(epoll, "output");
  exactly(master, 1);
  told_once(epoll, "read");
  put(master, "k");
  told_once(epoll, "a key");
  close(master);
  master = -1;
  told_once(epoll, "hung up");
}

/* Several terminals at once: it sleeps until one of them has something, and names that one. */
enum { MANY = 3 };
static int masters[MANY], slaves[MANY];
static void polls_many(void) {
  struct pollfd all[MANY];
  for (int at = 0; at < MANY; at++) all[at] = (struct pollfd){slaves[at], POLLIN, 0};
  say("polls");
  int count = poll(all, MANY, -1);
  char line[64];
  snprintf(line, sizeof line, "%d: %d %d %d", count, all[0].revents == POLLIN, all[1].revents == POLLIN, all[2].revents == POLLIN);
  say(line);
}
static void many(void) {
  for (int at = 0; at < MANY; at++) {
    open_pair();
    make_raw(slave, 1, 0);
    masters[at] = master;
    slaves[at] = slave;
  }
  master = -1;
  struct job job = start(polls_many, SAME_GROUP);
  until_in(job, "polls");
  printf("it says %s\n", murmur(job));
  put(masters[1], "x");
  printf("then %s\n", said(job));
  puts(end_of(job));
}

/* The master sees output, and that everybody has left. */
static void master_side(void) {
  open_pair();
  make_raw(slave, 1, 0);
  printf("new: %s\n", events_of(master, POLLIN | POLLOUT, 0));
  put(slave, "x");
  printf("with output: %s\n", events_of(master, POLLIN | POLLOUT, PATIENCE_MS));
  printf("which is %s\n", got(master));
  close(slave);
  printf("nobody there: %s", events_of(master, POLLIN, PATIENCE_MS));
  printf(", read %s\n", got(master));
  slave = another_slave(O_RDWR);
  printf("open again: %s\n", events_of(master, POLLIN | POLLOUT, 0));
}
/* Whoever waits at the master hears of output, and that the last program has left. */
static void waits_at_master(void) {
  close(slave);
  say("reads");
  say(got(master));
  say("polls");
  say(events_of(master, POLLIN, -1));
  say(got(master));
  say("polls again");
  say(strstr(events_of(master, POLLIN, -1), "hup") ? "hup" : "something else");
}
static void master_waits(void) {
  open_pair();
  make_raw(slave, 1, 0);
  lends_master = 1;
  struct job job = start(waits_at_master, SAME_GROUP);
  until_in(job, "reads");
  printf("a read: %s", murmur(job));
  put(slave, "one");
  printf(", then %s\n", said(job));
  until_in(job, "polls");
  printf("a poll: %s", murmur(job));
  put(slave, "two");
  printf(", then %s", said(job));
  printf(", %s\n", said(job));
  until_in(job, "polls again");
  printf("a poll: %s", murmur(job));
  close(slave);
  slave = -1;
  printf(", nobody there: %s\n", said(job));
  puts(end_of(job));
}
/* The slave sees that the master has gone, whatever it asks for. */
static void hung_up(void) {
  open_pair();
  struct job job = start(polls_for_input, SAME_GROUP);
  until_in(job, "polls");
  close(master);
  master = -1;
  printf("the waiting poll: %s", said(job));
  printf(", read %s\n", said(job));
  puts(end_of(job));
  printf("a new one: %s\n", events_of(slave, POLLIN | POLLOUT, 0));
  printf("one that asks for nothing: %s\n", events_of(slave, 0, 0));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"whole-line", whole_line}, {"nothing-there", nothing_there}, {"room", room},       {"room-or-input", room_or_input},
      {"many", many},             {"master", master_side},          {"hung-up", hung_up}, {"master-waits", master_waits},
      {"changes", changes},       {0},
  };
  return play(count, args, scenes);
}

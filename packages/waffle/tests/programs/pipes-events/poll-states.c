/* What `poll` and epoll say of an end in each state, and what ends a wait that asks for nothing. */
#include "common.h"
#include <pty.h>
#include <signal.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <termios.h>

static const char *names_of(int bits) {
  static const struct {
    int bit;
    const char *name;
  } known[] = {{POLLIN, "IN "}, {POLLOUT, "OUT "}, {POLLERR, "ERR "}, {POLLHUP, "HUP "}, {POLLNVAL, "NVAL "}};
  static char texts[4][32];
  static int turn;
  char *text = strcpy(texts[turn++ % 4], bits == 0 ? "none " : "");
  for (size_t at = 0; at < sizeof known / sizeof *known; at++)
    if (bits & known[at].bit) strcat(text, known[at].name);
  text[strlen(text) - 1] = 0;
  return text;
}
static const char *state(int fd) { return names_of(ready(fd, POLLIN | POLLOUT, 0)); }

static void fill(int fd) {
  static char block[4096];
  waits(fd, 0);
  while (write(fd, block, sizeof block) > 0) continue;
}
static void states(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  printf("empty: %s and %s\n", state(ends[0]), state(ends[1]));
  put(ends[1], "x");
  printf("a byte: %s and %s\n", state(ends[0]), state(ends[1]));
  close(ends[1]);
  printf("without a writer: %s", state(ends[0]));
  take(ends[0]);
  printf(", and empty: %s\n", state(ends[0]));
  sure(pipe(ends), "pipe");
  close(ends[0]);
  printf("without a reader: %s\n", state(ends[1]));
  sure(pipe(ends), "pipe");
  fill(ends[1]);
  printf("full: %s and %s", state(ends[0]), state(ends[1]));
  close(ends[0]);
  printf(", and without a reader: %s\n", state(ends[1]));
  sure(mkfifo("fifo", 0600), "mkfifo");
  int both = sure(open("fifo", O_RDWR), "open");
  printf("a FIFO for both: %s", state(both));
  put(both, "x");
  printf(", with a byte: %s\n", state(both));
}
static void terminal(void) {
  int master, slave;
  struct termios raw = {0};
  raw.c_cflag = CS8;
  sure(openpty(&master, &slave, NULL, &raw, NULL), "openpty");
  printf("a master: %s\n", state(master));
  put(slave, "x");
  close(slave);
  printf("a byte, and the slave is closed: %s", state(master));
  take(master);
  printf(", and empty: %s\n", state(master));
}

/* Edge-triggered: each change is told once, and a read is no change. */
static int events;
static const char *edge(void) {
  struct epoll_event event;
  if (epoll_wait(events, &event, 1, 0) != 1) return "nothing";
  /* Its bits need not be those of `poll`. */
  return names_of((event.events & EPOLLIN ? POLLIN : 0) | (event.events & EPOLLHUP ? POLLHUP : 0) |
                  (event.events & ~(EPOLLIN | EPOLLHUP) ? POLLERR : 0));
}
static void last_events(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  waits(ends[0], 0);
  events = sure(epoll_create1(0), "epoll_create1");
  struct epoll_event event = {.events = EPOLLIN | EPOLLET};
  sure(epoll_ctl(events, EPOLL_CTL_ADD, ends[0], &event), "epoll_ctl");
  char byte;
  put(ends[1], "ab");
  printf("written: %s", edge());
  printf(", then %s\n", edge());
  read(ends[0], &byte, 1);
  printf("a byte is read: %s", edge());
  read(ends[0], &byte, 1);
  printf(", and the last one: %s\n", edge());
  put(ends[1], "c");
  close(ends[1]);
  printf("written and closed: %s", edge());
  printf(", then %s\n", edge());
  for (int each = 0; each < 2; each++) {
    printf("%s is read: ", each ? "the end" : "the last byte");
    printf("%s", take(ends[0]));
    printf(", %s\n", edge());
  }
}

/* With room for one event, each that is ready has its turn. */
static void turns(void) {
  int files[3];
  events = sure(epoll_create1(0), "epoll_create1");
  for (int at = 0; at < 3; at++) {
    files[at] = sure(eventfd(1, 0), "eventfd");
    struct epoll_event event = {.events = EPOLLIN | (at == 2 ? EPOLLET : 0), .data.u32 = at + 1};
    sure(epoll_ctl(events, EPOLL_CTL_ADD, files[at], &event), "epoll_ctl");
  }
  printf("one after the other:");
  for (int turn = 0; turn < 5; turn++) {
    struct epoll_event event = {0};
    epoll_wait(events, &event, 1, 0);
    printf(" %u", event.data.u32);
  }
  puts("");
}
/* One file with many numbers is told for each. */
static void aliases(void) {
  enum { NUMBERS = 64 };
  struct epoll_event told[NUMBERS + 1];
  int file = sure(eventfd(0, EFD_NONBLOCK), "eventfd");
  events = sure(epoll_create1(0), "epoll_create1");
  for (int at = 0; at < NUMBERS; at++) {
    struct epoll_event event = {.events = EPOLLIN};
    sure(epoll_ctl(events, EPOLL_CTL_ADD, sure(dup(file), "dup"), &event), "epoll_ctl");
  }
  printf("idle: %d", epoll_wait(events, told, NUMBERS + 1, 0));
  eventfd_write(file, 1);
  printf(", written: %d", epoll_wait(events, told, NUMBERS + 1, 0));
  eventfd_t value;
  eventfd_read(file, &value);
  printf(", read: %d\n", epoll_wait(events, told, NUMBERS + 1, 0));
}

/* A wait that asks for no event ends when the other side goes. */
static void wait_for_end(const char *what, int mine, int other, int is_reset) {
  int up[2];
  sure(pipe(up), "pipe");
  if (is_reset) put(mine, "x");
  pid_t child = checked(fork());
  if (child == 0) {
    close(other);
    tell(up[1], 'r');
    printf("%s: %s\n", what, names_of(ready(mine, 0, PATIENCE_MS)));
    _exit(0);
  }
  close(mine);
  hear(up[0]);
  rest(AT_REST_MS);
  close(other);
  news_of(child);
}
static void ends_wait(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  wait_for_end("the writer goes", ends[0], ends[1], 0);
  sure(pipe(ends), "pipe");
  wait_for_end("the reader goes", ends[1], ends[0], 0);
  sure(socketpair(AF_UNIX, SOCK_STREAM, 0, ends), "socketpair");
  wait_for_end("the other socket goes", ends[0], ends[1], 0);
  sure(socketpair(AF_UNIX, SOCK_STREAM, 0, ends), "socketpair");
  wait_for_end("it goes with a byte unread", ends[0], ends[1], 1);
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"states", states}, {"terminal", terminal}, {"last-events", last_events},
      {"turns", turns},   {"aliases", aliases},   {"ends-wait", ends_wait},
  };
  begin();
  signal(SIGPIPE, SIG_IGN);
  return PLAY(scenes, args[1]);
}

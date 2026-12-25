/* eventfd, signalfd and epoll: what they refuse, and what they are to other processes. */
#include "common.h"
#include "../../kernel/guests/terminals/inotify.h"
#include <pty.h>
#include <signal.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/timerfd.h>
#include <termios.h>

static char self[64];
static void *const nowhere = (void *)-8;

static const char *number(int fd) {
  static char text[4][24];
  static int turn;
  uint64_t value;
  if (read(fd, &value, sizeof value) != sizeof value) return error_name(errno);
  char *to = text[turn++ % 4];
  snprintf(to, sizeof *text, "%llu", (unsigned long long)value);
  return to;
}
static void add(int fd, uint64_t value) { sure(write(fd, &value, sizeof value), "add"); }
/* The answer of a call that is made for its error. */
static const char *refused(ssize_t result) { return result < 0 ? error_name(errno) : "taken"; }

static void counters(void) {
  uint64_t most = UINT64_MAX;
  uint32_t half;
  int counter = sure(eventfd(5, 0), "eventfd"), copy = sure(dup(counter), "dup");
  add(copy, 7);
  printf("both numbers have one count: %d", comes(counter, 0));
  printf(" %s\n", number(counter));
  waits(counter, 0);
  printf("empty: %s\n", number(copy));
  printf("half a number: %s\n", refused(read(counter, &half, sizeof half)));
  printf("more than it can hold: %s\n", refused(write(counter, &most, sizeof most)));
  add(counter, 9);
  printf("a number from nowhere: %s", refused(write(counter, nowhere, sizeof most)));
  printf(", and the count is still %s\n", number(counter));
  counter = sure(eventfd(2, EFD_NONBLOCK | EFD_SEMAPHORE), "eventfd");
  printf("one at a time: %s", number(counter));
  printf(" %s", number(counter));
  printf(" %s\n", number(counter));
  int timer = sure(timerfd_create(CLOCK_MONOTONIC, 0), "timerfd_create");
  printf("a timer that is written: %s\n", refused(write(timer, &most, sizeof most)));
}

static int took(int fd) {
  struct signalfd_siginfo info;
  return read(fd, &info, sizeof info) == sizeof info ? (int)info.ssi_signo : -errno;
}
static void block(int first, int second) {
  sigset_t set = set_of(first);
  sigaddset(&set, second);
  sigprocmask(SIG_BLOCK, &set, NULL);
}
static void signals(void) {
  struct signalfd_siginfo infos[3];
  sigset_t both = set_of(SIGUSR1), one = set_of(SIGUSR2);
  sigaddset(&both, SIGUSR2);
  block(SIGUSR1, SIGUSR2);
  int file = sure(signalfd(-1, &both, SFD_NONBLOCK), "signalfd");
  printf("nothing: %s\n", refused(read(file, infos, sizeof infos)));
  raise(SIGUSR2);
  raise(SIGUSR1);
  int count = read(file, infos, sizeof infos) / (int)sizeof *infos;
  printf("in one read: %d, the lower one first: %d\n", count,
         infos[0].ssi_signo == SIGUSR1 && infos[1].ssi_signo == SIGUSR2);
  printf("a new mask, the same number: %d", signalfd(file, &one, 0) == file);
  printf(", and it still doesn't wait: %s\n", refused(read(file, infos, sizeof infos)));
  raise(SIGUSR2);
  printf("room for half of one: %s\n", refused(read(file, infos, sizeof *infos / 2)));
  printf("written: %s\n", refused(write(file, infos, sizeof *infos)));
  printf("the signal is still there: %d\n", took(file) == SIGUSR2);
}

/* A signal that waits goes with the process into its next program. A child has signals of its own. */
static int new_file(int signal) {
  const sigset_t mask = set_of(signal);
  block(signal, signal);
  return sure(signalfd(-1, &mask, SFD_NONBLOCK), "signalfd");
}
static void after_exec(void) {
  printf("the new program takes it: %d\n", took(STDIN_FILENO) == SIGUSR1);
  printf("and there is no more: %d\n", took(STDIN_FILENO) == -EAGAIN);
}
static int watch(int events, int fd, int bits) {
  struct epoll_event event = {.events = bits, .data.fd = fd};
  return epoll_ctl(events, EPOLL_CTL_ADD, fd, &event);
}
static int new_watch(int fd, int bits) {
  int events = sure(epoll_create1(0), "epoll_create1");
  sure(watch(events, fd, bits), "epoll_ctl");
  return events;
}
static int told(int events) {
  struct epoll_event event;
  return epoll_wait(events, &event, 1, 0);
}
static void whose_signal(void) {
  int up[2], down[2];
  sure(pipe(up), "pipe");
  sure(pipe(down), "pipe");
  int file = new_file(SIGUSR1), events = new_watch(file, EPOLLIN);
  pid_t child = checked(fork());
  if (child == 0) {
    raise(SIGUSR1);
    tell(up[1], 's');
    hear(down[0]);
    printf("the child takes its own: %d", took(file) == SIGUSR1);
    printf(", and no other: %d\n", took(file) == -EAGAIN);
    raise(SIGUSR1);
    dup2(file, STDIN_FILENO);
    execl(self, self, "after-exec", NULL);
    _exit(99);
  }
  hear(up[0]);
  printf("the parent hears of nothing: %d %d\n", told(events), took(file) == -EAGAIN);
  raise(SIGUSR1);
  printf("of its own it does: %d\n", told(events));
  tell(down[1], 'g');
  printf("%s\n", news_of(child));
  printf("the parent's one is still there: %d\n", took(file) == SIGUSR1);
}

static const char *half(int bits) {
  if (bits & (POLLERR | POLLHUP)) return "gone";
  if (bits == 0) return "nothing";
  if (!(bits & POLLRDHUP)) return "bytes";
  return bits & POLLIN ? "bytes and the end" : "the end";
}
static void half_closed(void) {
  int ends[2];
  sure(socketpair(AF_UNIX, SOCK_STREAM, 0, ends), "socketpair");
  put(ends[1], "text");
  printf("bytes: %s", half(ready(ends[0], POLLRDHUP, 0)));
  shutdown(ends[1], SHUT_WR);
  printf(", then the end: %s\n", half(ready(ends[0], POLLRDHUP, 0)));
  printf("epoll: %d, and for the other side %d", told(new_watch(ends[0], EPOLLRDHUP)), told(new_watch(ends[1], EPOLLRDHUP)));
  sure(socketpair(AF_UNIX, SOCK_STREAM, 0, ends), "socketpair");
  int events = new_watch(ends[0], EPOLLRDHUP);
  printf("\nopen: %d", told(events));
  shutdown(ends[0], SHUT_RD);
  printf(", its own reading ends: %d\n", told(events));
  printf("a datagram socket: %s\n", half(ready(sure(socket(AF_INET, SOCK_DGRAM, 0), "socket"), POLLRDHUP, 0)));
}

/* Who asks for both gets both in one answer. */
static void bytes_and_end(void) {
  int ends[2];
  sure(socketpair(AF_UNIX, SOCK_STREAM, 0, ends), "socketpair");
  put(ends[1], "text");
  printf("open: %s", half(ready(ends[0], POLLIN | POLLRDHUP, 0)));
  shutdown(ends[1], SHUT_WR);
  printf(", then %s", half(ready(ends[0], POLLIN | POLLRDHUP, 0)));
  printf(", or only the %s that it asks for\n", half(ready(ends[0], POLLIN, 0)));
}

static void refusals(void) {
  int events = sure(epoll_create1(0), "epoll_create1"), counter = sure(eventfd(0, 0), "eventfd");
  int file = sure(open("file", O_CREAT | O_RDWR, 0600), "open");
  struct epoll_event event = {.events = EPOLLIN};
  char byte;
  printf("an unknown flag: %s\n", refused(epoll_create1(1)));
  printf("read: %s\n", refused(read(events, &byte, 1)));
  printf("an event from nowhere: %s\n", refused(epoll_ctl(events, EPOLL_CTL_ADD, counter, nowhere)));
  printf("no descriptor: %s\n", refused(epoll_ctl(events, EPOLL_CTL_ADD, 77, &event)));
  printf("a plain file: %s\n", refused(epoll_ctl(events, EPOLL_CTL_ADD, file, &event)));
  printf("itself: %s\n", refused(epoll_ctl(events, EPOLL_CTL_ADD, events, &event)));
  printf("an unknown order: %s\n", refused(epoll_ctl(events, 9, counter, &event)));
  printf("not there: %s", refused(epoll_ctl(events, EPOLL_CTL_DEL, counter, NULL)));
  printf(" %s\n", refused(epoll_ctl(events, EPOLL_CTL_MOD, counter, &event)));
  sure(watch(events, counter, EPOLLIN), "epoll_ctl");
  printf("twice: %s\n", refused(watch(events, counter, EPOLLIN)));
}
static void more_refusals(void) {
  int events = sure(epoll_create1(0), "epoll_create1"), counter = sure(eventfd(0, 0), "eventfd");
  printf("written: %s\n", refused(write(events, "x", 1)));
  printf("EPOLLEXCLUSIVE and EPOLLONESHOT: %s\n", refused(watch(events, counter, EPOLLIN | EPOLLEXCLUSIVE | EPOLLONESHOT)));
}
static void its_name(void) {
  char name[64] = {0}, path[32];
  snprintf(path, sizeof path, "/proc/self/fd/%d", sure(epoll_create1(0), "epoll_create1"));
  sure(readlink(path, name, sizeof name - 1), "readlink");
  puts(name);
}

/*
 * Room that isn't there: nothing counts as read or told. On Linux that is so for an address outside of every process, as
 * here. For one inside, where nothing is, Linux has taken the count, the ticks or the signal already.
 */
static const char *read_nowhere(int fd, size_t size) { return refused(read(fd, nowhere, size)); }
static void no_room(void) {
  enum { ROOM = 5000 };
  struct itimerspec soon = {.it_value = {0, MS_NS}};
  int counter = sure(eventfd(9, 0), "eventfd"), timer = sure(timerfd_create(CLOCK_MONOTONIC, 0), "timerfd_create");
  printf("a count for nowhere: %s", read_nowhere(counter, 8));
  printf(", then %s\n", number(counter));
  sure(timerfd_settime(timer, 0, &soon, NULL), "timerfd_settime");
  comes(timer, PATIENCE_MS);
  printf("a timer for nowhere: %s", read_nowhere(timer, 8));
  printf(", then %s\n", number(timer));
  int file = new_file(SIGUSR1);
  raise(SIGUSR1);
  printf("a signal for nowhere: %s", read_nowhere(file, sizeof(struct signalfd_siginfo)));
  printf(", then it is there: %d\n", took(file) == SIGUSR1);
  static struct epoll_event all[ROOM];
  int events = new_watch(sure(eventfd(1, 0), "eventfd"), EPOLLIN | EPOLLONESHOT);
  sure(watch(events, sure(eventfd(1, 0), "eventfd"), EPOLLIN | EPOLLONESHOT), "epoll_ctl");
  printf("events for nowhere: %s\n", refused(epoll_wait(events, nowhere, 2, 0)));
  printf("both are told: %d", epoll_wait(events, all, ROOM, 0));
  printf(", then %d\n", epoll_wait(events, all, ROOM, 0));
}

static void one_in_another(void) {
  enum { MANY = 10 };
  int all[MANY], count = 1;
  int counter = sure(eventfd(0, 0), "eventfd");
  all[0] = new_watch(counter, EPOLLIN);
  for (; count < MANY; count++) {
    all[count] = sure(epoll_create1(0), "epoll_create1");
    if (watch(all[count], all[count - 1], EPOLLIN) < 0) break;
  }
  printf("%d in one another, then %s\n", count, error_name(errno));
  printf("a circle: %s\n", refused(watch(all[0], all[1], EPOLLIN)));
  printf("the outer one: %d", told(all[count - 1]));
  add(counter, 1);
  printf(", then %d\n", told(all[count - 1]));
}

/* One of two that a semaphore counts is taken. That is no news. */
static void still_one(void) {
  int counter = sure(eventfd(2, EFD_SEMAPHORE), "eventfd"), events = new_watch(counter, EPOLLIN | EPOLLET);
  printf("two: %d", told(events));
  printf(", %s is taken: %d", number(counter), told(events));
  add(counter, 1);
  printf(", one is added: %d\n", told(events));
}

/* A program that began with these files waits for what others do with them. */
static void wait_for_all(void) {
  static const char *const names[] = {"the socket", "the pipe", "the terminal"};
  enum { FIRST = 10, FILES = 3 };
  int events = sure(epoll_create1(0), "epoll_create1");
  for (int at = 0; at < FILES; at++) sure(watch(events, FIRST + at, at == 0 ? EPOLLRDHUP : EPOLLIN), "epoll_ctl");
  tell(STDERR_FILENO, 'r');
  for (int at = 0; at < FILES; at++) {
    struct epoll_event event = {0};
    if (epoll_wait(events, &event, 1, PATIENCE_MS) != 1) give_up("nobody comes");
    const int bits = event.events;
    printf("%s: %s\n", names[event.data.fd - FIRST], bits & EPOLLRDHUP ? "the end" : bits & EPOLLHUP ? "gone" : "bytes");
    epoll_ctl(events, EPOLL_CTL_DEL, event.data.fd, NULL);
    tell(STDERR_FILENO, 'n');
  }
}
static void other_program(void) {
  int up[2], sockets[2], ends[2], master, slave;
  struct termios raw = {0};
  raw.c_cflag = CS8;
  sure(pipe2(up, O_CLOEXEC), "pipe");
  sure(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sockets), "socketpair");
  sure(pipe2(ends, O_CLOEXEC), "pipe");
  sure(openpty(&master, &slave, NULL, &raw, NULL), "openpty");
  fcntl(master, F_SETFD, FD_CLOEXEC);
  pid_t child = checked(fork());
  if (child == 0) {
    /* First out of the way of the numbers that they get. */
    const int files[] = {fcntl(sockets[0], F_DUPFD_CLOEXEC, 20), fcntl(ends[0], F_DUPFD_CLOEXEC, 20),
                         fcntl(slave, F_DUPFD_CLOEXEC, 20)};
    dup2(up[1], STDERR_FILENO);
    for (int at = 0; at < 3; at++) sure(dup2(files[at], 10 + at), "dup2");
    execl(self, self, "wait-for-all", NULL);
    _exit(99);
  }
  close(up[1]);
  hear(up[0]);
  rest(AT_REST_MS);
  shutdown(sockets[0], SHUT_RD);
  hear(up[0]);
  rest(AT_REST_MS);
  close(ends[1]);
  hear(up[0]);
  rest(AT_REST_MS);
  put(master, "x");
  printf("%s\n", news_of(child));
}

/* A child puts the pipe into an epoll that it has from its parent, and ends. */
static void add_there(void) { sure(watch(10, 11, EPOLLIN), "epoll_ctl"); }
static void added_by_child(int is_spawned) {
  extern char **environ;
  char *args[] = {self, "add-there", NULL};
  int ends[2];
  pid_t child;
  sure(pipe(ends), "pipe");
  int events = sure(epoll_create1(0), "epoll_create1");
  sure(dup2(events, 10), "dup2");
  sure(dup2(ends[0], 11), "dup2");
  if (is_spawned) started(posix_spawn(&child, self, NULL, NULL, args, environ));
  else child = checked(fork());
  if (child == 0) {
    add_there();
    _exit(0);
  }
  printf("%s: %s", is_spawned ? "spawned" : "forked", news_of(child));
  printf(", nothing: %d", told(events));
  put(ends[1], "x");
  printf(", a byte: %d", told(events));
  printf(", taken out: %d\n", epoll_ctl(events, EPOLL_CTL_DEL, 11, NULL));
  close(events);
  close(ends[0]);
  close(ends[1]);
}
static void by_child(void) {
  added_by_child(0);
  added_by_child(1);
}

static void room_again(void) {
  static char block_[4096];
  int ends[2];
  sure(pipe2(ends, O_NONBLOCK), "pipe");
  int events = new_watch(ends[1], EPOLLOUT | EPOLLET);
  printf("empty: %d", told(events));
  while (write(ends[1], block_, sizeof block_) > 0) continue;
  printf(", full: %d", told(events));
  read(ends[0], block_, sizeof block_);
  printf(", a block is read: %d\n", told(events));
}

/* Four files in one message. The sender has closed its own before they are taken. */
enum { GIVEN = 4 };
union rights {
  char bytes[CMSG_SPACE(GIVEN * sizeof(int))];
  struct cmsghdr head;
};
static struct msghdr message_of(union rights *extra) {
  static char byte = 'x';
  static struct iovec text = {&byte, 1};
  return (struct msghdr){.msg_iov = &text, .msg_iovlen = 1, .msg_control = extra->bytes, .msg_controllen = sizeof extra->bytes};
}
static void given(void) {
  int pair[2], files[GIVEN];
  union rights extra = {0};
  struct msghdr message = message_of(&extra);
  struct itimerspec soon = {.it_value = {0, MS_NS}};
  sure(socketpair(AF_UNIX, SOCK_STREAM, 0, pair), "socketpair");
  int always = sure(eventfd(1, 0), "eventfd");
  files[0] = sure(eventfd(19, 0), "eventfd");
  files[1] = sure(timerfd_create(CLOCK_MONOTONIC, 0), "timerfd_create");
  files[2] = new_file(SIGUSR1);
  files[3] = new_watch(always, EPOLLIN | EPOLLET);
  sure(timerfd_settime(files[1], 0, &soon, NULL), "timerfd_settime");
  raise(SIGUSR1);
  extra.head = (struct cmsghdr){.cmsg_level = SOL_SOCKET, .cmsg_type = SCM_RIGHTS, .cmsg_len = CMSG_LEN(sizeof files)};
  memcpy(CMSG_DATA(&extra.head), files, sizeof files);
  sure(sendmsg(pair[0], &message, 0), "sendmsg");
  for (int at = 0; at < GIVEN; at++) close(files[at]);
  memset(&extra, 0, sizeof extra);
  message = message_of(&extra);
  sure(recvmsg(pair[1], &message, 0), "recvmsg");
  printf("all four: %d\n", extra.head.cmsg_len == CMSG_LEN(sizeof files));
  memcpy(files, CMSG_DATA(&extra.head), sizeof files);
  printf("the counter: %s, the timer: %s", number(files[0]), number(files[1]));
  printf(", the signal: %d\n", took(files[2]) == SIGUSR1);
  printf("epoll is ready: %d", comes(files[3], 0));
  printf(", and still tells it: %d\n", told(files[3]));
}

/* Nothing in them has a place, and still each says that it is at the start. */
static void at_the_start(void) {
  enum { KINDS = 5 };
  static const char *const names[KINDS] = {"eventfd", "timerfd", "signalfd", "epoll", "inotify"};
  int files[KINDS] = {eventfd(0, 0), timerfd_create(CLOCK_MONOTONIC, 0), new_file(SIGUSR1), epoll_create1(0), inotify_init1(0)};
  for (int at = 0; at < KINDS; at++) {
    off_t place = lseek(sure(files[at], names[at]), 7, SEEK_SET);
    printf("%s: %s %d\n", names[at], refused(place), (int)place);
  }
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"counters", counters},
      {"signals", signals},
      {"after-exec", after_exec},
      {"whose-signal", whose_signal},
      {"half-closed", half_closed},
      {"bytes-and-end", bytes_and_end},
      {"refusals", refusals},
      {"more-refusals", more_refusals},
      {"its-name", its_name},
      {"no-room", no_room},
      {"one-in-another", one_in_another},
      {"still-one", still_one},
      {"wait-for-all", wait_for_all},
      {"other-program", other_program},
      {"add-there", add_there},
      {"by-child", by_child},
      {"room-again", room_again},
      {"given", given},
      {"at-the-start", at_the_start},
  };
  begin();
  strcpy(self, path_of(args[0]));
  return PLAY(scenes, args[1]);
}

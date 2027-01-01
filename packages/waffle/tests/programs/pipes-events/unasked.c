/* Changes of a file that its watch didn't ask for. An epoll that is watched itself shows who heard of them. */
#include "common.h"
#include "../../kernel/guests/terminals/inotify.h"
#include <pty.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/timerfd.h>
#include <sys/un.h>

enum { SOON_MS = 30, FULL = 4096, MOST_AT_ONCE = 16 };
/* The end that is watched, and the one that something happens at. */
static int near, far;

#ifdef __wasm__
__attribute__((import_module("runtime_proc"), import_name("pidfd_open"))) int32_t raw_pidfd(int32_t, int32_t);
static int pidfd(pid_t pid) { return raw_pidfd(pid, 0); }
#else
#include <sys/syscall.h>
static int pidfd(pid_t pid) { return syscall(SYS_pidfd_open, pid, 0); }
#endif

static int reader(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  far = ends[1];
  return ends[0];
}
static void fill(int fd) {
  static const char page[FULL];
  waits(fd, 0);
  while (write(fd, page, sizeof page) > 0) continue;
}
static void empty(int fd) {
  static char page[FULL];
  waits(fd, 0);
  while (read(fd, page, sizeof page) > 0) continue;
}
static int writer(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  far = ends[0];
  fill(ends[1]);
  return ends[1];
}
static int connection(void) {
  int ends[2];
  sure(socketpair(AF_UNIX, SOCK_STREAM, 0, ends), "socketpair");
  far = ends[1];
  return ends[0];
}
static int full_connection(void) {
  const int end = connection();
  fill(end);
  return end;
}
static int counter(void) { return far = sure(eventfd(0, EFD_NONBLOCK), "eventfd"); }
static int full_counter(void) {
  const uint64_t most = UINT64_MAX - 1;
  counter();
  sure(write(far, &most, sizeof most), "write");
  return far;
}
static int timer(void) { return far = sure(timerfd_create(CLOCK_MONOTONIC, 0), "timerfd_create"); }
static pid_t child;
static int process(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  child = checked(fork());
  if (child == 0) {
    close(ends[1]);
    hear(ends[0]);
    _exit(0);
  }
  close(ends[0]);
  far = ends[1];
  return sure(pidfd(child), "pidfd_open");
}
static int folder(void) {
  const int fd = sure(inotify_init1(0), "inotify_init1");
  sure(inotify_add_watch(fd, ".", IN_CREATE), "inotify_add_watch");
  return fd;
}
static int signals(void) {
  const sigset_t set = set_of(SIGUSR1);
  sigprocmask(SIG_BLOCK, &set, NULL);
  const int fd = sure(signalfd(-1, &set, SFD_NONBLOCK), "signalfd");
  /* The one that the case before has sent. */
  empty(fd);
  return fd;
}
static struct sockaddr_un place = {.sun_family = AF_UNIX, .sun_path = "here"};
static int listener(void) {
  const int fd = sure(socket(AF_UNIX, SOCK_STREAM, 0), "socket");
  unlink(place.sun_path);
  sure(bind(fd, (struct sockaddr *)&place, sizeof place), "bind");
  sure(listen(fd, 5), "listen");
  return fd;
}
static int terminal(void) {
  int ends[2];
  sure(openpty(&ends[0], &ends[1], NULL, NULL, NULL), "openpty");
  far = ends[0];
  return ends[1];
}
static int keyboard(void) {
  const int slave = terminal(), master = far;
  far = slave;
  return master;
}
static int epoll(void) {
  struct epoll_event event = {.events = EPOLLIN};
  const int fd = sure(epoll_create1(0), "epoll_create1");
  sure(epoll_ctl(fd, EPOLL_CTL_ADD, counter(), &event), "epoll_ctl");
  return fd;
}

static void write_line(void) { put(far, "x\n"); }
/* On Linux somebody else takes it from one end of a terminal to the other. */
static void type_line(void) {
  write_line();
  comes(near, PATIENCE_MS);
}
static void take_all(void) { empty(far); }
static void let_go(void) { close(far); }
static void count_up(void) {
  const uint64_t one = 1;
  sure(write(far, &one, sizeof one), "write");
}
static void comes_due(void) {
  const struct itimerspec soon = {.it_value = {0, SOON_MS * MS_NS}};
  sure(timerfd_settime(far, 0, &soon, NULL), "timerfd_settime");
  /* Whoever reads it has to wait until it is due. Only a look at it tells the others. */
  comes(far, PATIENCE_MS);
}
static void ends(void) {
  siginfo_t info;
  tell(far, 'e');
  sure(waitid(P_PID, child, &info, WEXITED | WNOWAIT), "waitid");
}
static void is_gone(void) {
  ends();
  sure(waitpid(child, NULL, 0), "waitpid");
}
static void make_file(void) {
  unlink("new");
  close(sure(open("new", O_CREAT | O_WRONLY, 0600), "open"));
}
static void send_signal(void) { sure(raise(SIGUSR1), "raise"); }
static void connects(void) {
  const int fd = sure(socket(AF_UNIX, SOCK_STREAM, 0), "socket");
  sure(connect(fd, (struct sockaddr *)&place, sizeof place), "connect");
}

static void add(int epoll, int fd, uint32_t events) {
  struct epoll_event event = {.events = events};
  sure(epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &event), "epoll_ctl");
}
static int told(int epoll) {
  struct epoll_event event;
  return sure(epoll_wait(epoll, &event, 1, 0), "epoll_wait");
}
/* Everything from this number on is closed again, because there are only so many epolls at once. */
static int first;
static int then_close(int answer) {
  for (int at = 0; at < MOST_AT_ONCE; at++) close(first + at);
  return answer;
}
/* Whether an epoll around it hears once more that something else, which stays as it is, can be read. */
static int is_heard(int (*make)(void), void (*act)(void), uint32_t asked) {
  const int fd = near = make(), other = sure(eventfd(1, 0), "eventfd");
  const int inner = sure(epoll_create1(0), "epoll_create1"), outer = sure(epoll_create1(0), "epoll_create1");
  add(inner, other, EPOLLIN);
  add(inner, fd, asked);
  add(outer, inner, EPOLLIN | EPOLLET);
  if (told(outer) != 1 || told(outer) != 0) printf("(not quiet) ");
  act();
  return then_close(told(outer));
}
/* The same for who asks only for changes of the file itself. */
static int is_told(int (*make)(void), void (*act)(void), uint32_t asked) {
  const int fd = near = make(), own = sure(epoll_create1(0), "epoll_create1");
  add(own, fd, asked | EPOLLET);
  told(own);
  if (told(own) != 0) printf("(not quiet) ");
  act();
  return then_close(told(own));
}

int main(int count, char **words) {
  (void)words;
  static const struct {
    const char *about;
    int (*make)(void);
    void (*act)(void);
    uint32_t is, is_not;
  } changes[] = {
      {"a pipe gets a byte", reader, write_line, EPOLLIN, EPOLLOUT},
      {"a pipe has no writer any more", reader, let_go, EPOLLIN, EPOLLOUT},
      {"a pipe has room", writer, take_all, EPOLLOUT, EPOLLIN},
      {"a pipe has no reader any more", writer, let_go, EPOLLOUT, EPOLLIN},
      {"a counter is counted up", counter, count_up, EPOLLIN, EPOLLOUT},
      {"a full counter is read", full_counter, take_all, EPOLLOUT, EPOLLIN},
      {"a timer is due", timer, comes_due, EPOLLIN, EPOLLOUT},
      {"a process ends", process, ends, EPOLLIN, EPOLLOUT},
      {"a process is gone", process, is_gone, EPOLLIN, EPOLLOUT},
      {"a file is made", folder, make_file, EPOLLIN, EPOLLOUT},
      {"a signal comes", signals, send_signal, EPOLLIN, EPOLLOUT},
      {"a connection gets bytes", connection, write_line, EPOLLIN, EPOLLOUT},
      {"a connection has room", full_connection, take_all, EPOLLOUT, EPOLLIN},
      {"a connection is closed", connection, let_go, EPOLLIN, EPOLLOUT},
      {"somebody connects", listener, connects, EPOLLIN, EPOLLOUT},
      {"a terminal gets a line", terminal, type_line, EPOLLIN, EPOLLOUT},
      {"a terminal shows something", keyboard, type_line, EPOLLIN, EPOLLOUT},
      {"an epoll has news", epoll, count_up, EPOLLIN, EPOLLOUT},
  };
  begin();
  close(first = sure(dup(STDOUT_FILENO), "dup"));
  /* This question has a case of its own, and the others leave it out. */
  if (count > 1) {
    printf("a terminal gets a line, and its watch asked for room: %d\n", is_told(terminal, type_line, EPOLLOUT));
    return 0;
  }
  for (size_t at = 0; at < sizeof changes / sizeof *changes; at++) {
    int (*const make)(void) = changes[at].make;
    void (*const act)(void) = changes[at].act;
    printf("%s: %d", changes[at].about, is_heard(make, act, changes[at].is));
    printf(", asked for the other %d", is_heard(make, act, changes[at].is_not));
    printf(", for nothing %d", is_heard(make, act, 0));
    printf("; itself %d", is_told(make, act, changes[at].is));
    if (make != terminal) printf(", the other %d", is_told(make, act, changes[at].is_not));
    printf("\n");
  }
  return 0;
}

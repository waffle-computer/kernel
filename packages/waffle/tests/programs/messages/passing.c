/* Open files in messages over a Unix socket: every kind, what both sides share, and what doesn't fit. */
#include "messages.h"
#include <signal.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/resource.h>
#include <sys/timerfd.h>

static int over[2];
static void joined(void) { pair_of(SOCK_STREAM, over); }
static int text_file(const char *path, const char *text) {
  int fd = must(open(path, O_CREAT | O_TRUNC | O_RDWR, 0600), path);
  must(write(fd, text, strlen(text)), "write");
  must(lseek(fd, 0, SEEK_SET), "lseek");
  return fd;
}
static int says(int fd, const char *wanted) {
  char text[ROOM + 1] = {0};
  return read(fd, text, ROOM) >= 0 && strcmp(text, wanted) == 0;
}
static int goes(int from, int to) { return write(from, "over", 4) == 4 && says(to, "over"); }

/* Each makes something, gives what is sent away, and keeps the other side of it in `mine`. */
static int a_file(int *mine) {
  *mine = -1;
  return text_file("text", "over");
}
static int a_folder(int *mine) {
  *mine = -1;
  must(mkdir("folder", 0700), "mkdir");
  close(text_file("folder/inside", "over"));
  return must(open("folder", O_RDONLY | O_DIRECTORY), "folder");
}
static int a_reader(int *mine) {
  struct witness ends = witness();
  *mine = ends.writer;
  return ends.reader;
}
static int a_writer(int *mine) {
  struct witness ends = witness();
  *mine = ends.reader;
  return ends.writer;
}
static int a_device(int *mine) {
  *mine = -1;
  return must(open("/dev/null", O_RDWR), "/dev/null");
}
static int a_counter(int *mine) {
  *mine = -1;
  return must(eventfd(3, 0), "eventfd");
}
static int a_timer(int *mine) {
  *mine = -1;
  int fd = must(timerfd_create(CLOCK_MONOTONIC, 0), "timerfd_create");
  struct itimerspec soon = {.it_value = {.tv_nsec = 1}};
  must(timerfd_settime(fd, 0, &soon, NULL), "timerfd_settime");
  return fd;
}
static int a_watcher(int *mine) {
  struct witness ends = witness();
  *mine = ends.writer;
  int fd = must(epoll_create1(0), "epoll_create1");
  struct epoll_event event = {.events = EPOLLIN, .data.fd = ends.reader};
  must(epoll_ctl(fd, EPOLL_CTL_ADD, ends.reader, &event), "epoll_ctl");
  return fd;
}
static int a_stream(int *mine) {
  int ends[2];
  pair_of(SOCK_STREAM, ends);
  *mine = ends[0];
  return ends[1];
}
static int a_datagram_socket(int *mine) {
  int ends[2];
  pair_of(SOCK_DGRAM, ends);
  *mine = ends[0];
  return ends[1];
}
static struct address here(void) {
  struct address to = {.four = {.sin_family = AF_INET}, .length = sizeof to.four};
  to.four.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return to;
}
static int a_tcp_listener(int *mine) {
  int fd = listening(here());
  *mine = connected(SOCK_STREAM, name_of(fd));
  return fd;
}
static int a_tcp_connection(int *mine) {
  int listener = listening(here());
  *mine = connected(SOCK_STREAM, name_of(listener));
  int fd = must(accept(listener, NULL, NULL), "accept");
  close(listener);
  return fd;
}
static int a_udp_socket(int *mine) {
  int fd = bound(SOCK_DGRAM, here());
  *mine = connected(SOCK_DGRAM, name_of(fd));
  return fd;
}
static int a_unix_listener(int *mine) {
  int fd = listening(at_path("listener"));
  *mine = connected(SOCK_STREAM, at_path("listener"));
  return fd;
}

static int can_read(int got, int mine) { return mine < 0 && says(got, "over"); }
static int can_open_in(int got, int mine) {
  int inside = openat(got, "inside", O_RDONLY);
  return mine < 0 && inside >= 0 && says(inside, "over");
}
static int hears_us(int got, int mine) { return goes(mine, got); }
static int reaches_us(int got, int mine) { return goes(got, mine); }
static int swallows(int got, int mine) { return mine < 0 && write(got, "over", 4) == 4 && says(got, ""); }
static int counts(int got, int mine) {
  eventfd_t count = 0;
  return mine < 0 && eventfd_read(got, &count) == 0 && count == 3;
}
static int rings(int got, int mine) { return mine < 0 && waits_for(got, POLLIN, PATIENCE_MS) == POLLIN; }
static int notices(int got, int mine) {
  struct epoll_event event;
  if (epoll_wait(got, &event, 1, 0) != 0) return 0;
  return write(mine, "over", 4) == 4 && epoll_wait(got, &event, 1, PATIENCE_MS) == 1 && says(event.data.fd, "over");
}
static int accepts(int got, int mine) {
  int served = accept(got, NULL, NULL);
  return served >= 0 && goes(mine, served) && goes(served, mine);
}

static void send_kinds(int datagram) {
  static const struct {
    const char *name;
    int (*make)(int *mine);
    int (*works)(int got, int mine);
  } all[] = {
      {"a file", a_file, can_read},
      {"a folder", a_folder, can_open_in},
      {"the end of a pipe that reads", a_reader, hears_us},
      {"the end of a pipe that writes", a_writer, reaches_us},
      {"a device", a_device, swallows},
      {"a counter", a_counter, counts},
      {"a timer", a_timer, rings},
      {"an epoll set", a_watcher, notices},
      {"a Unix stream", a_stream, hears_us},
      {"a Unix datagram socket", a_datagram_socket, hears_us},
      {"a Unix listener", a_unix_listener, accepts},
      {"a TCP listener", a_tcp_listener, accepts},
      {"a TCP connection", a_tcp_connection, reaches_us},
      {"a UDP socket", a_udp_socket, hears_us},
  };
  joined();
  for (size_t at = 0; at < sizeof all / sizeof *all; at++) {
    int mine;
    if ((all[at].make == a_datagram_socket) != datagram) continue;
    int file = all[at].make(&mine);
    ssize_t sent = send_file(over[0], "x", file);
    if (sent < 0) {
      printf("%s: %s\n", all[at].name, error_name(errno));
      continue;
    }
    close(file);
    int got = take_file(over[1]);
    printf("%s: %s\n", all[at].name, all[at].works(got, mine) ? "works" : "doesn't work");
  }
}

static void kinds(void) { send_kinds(0); }
static void datagram(void) { send_kinds(1); }

static const char *part_of(int fd) {
  static char texts[4][3];
  static int next;
  char *text = texts[next++ % 4];
  memset(text, 0, sizeof *texts);
  must(read(fd, text, 2), "read");
  return text;
}
static int closes_on_exec(int fd) { return (must(fcntl(fd, F_GETFD), "F_GETFD") & FD_CLOEXEC) != 0; }
static int is_patient(int fd) { return (must(fcntl(fd, F_GETFL), "F_GETFL") & O_NONBLOCK) == 0; }
static void shares(void) {
  joined();
  int own = text_file("text", "abcdefgh");
  const char *first = part_of(own);
  must(send_file(over[0], "x", own), "sendmsg");
  int free_one = dup(own);
  close(free_one);
  int got = take_file(over[1]);
  printf("it gets the lowest free number: %d\n", got == free_one);
  const char *second = part_of(got);
  printf("one position: %s %s %s\n", first, second, part_of(own));

  struct witness pipe = witness();
  must(fcntl(pipe.reader, F_SETFD, FD_CLOEXEC), "F_SETFD");
  must(send_file(over[0], "x", pipe.reader), "sendmsg");
  got = take_file(over[1]);
  printf("closes on exec: %d here, %d there\n", closes_on_exec(pipe.reader), closes_on_exec(got));
  must(fcntl(got, F_SETFL, O_NONBLOCK), "F_SETFL");
  printf("waits: %d here, %d there\n", is_patient(pipe.reader), is_patient(got));
  must(send_file(over[0], "x", pipe.writer), "sendmsg");
  struct parcel other = take(over[1], ROOM, 1, MSG_CMSG_CLOEXEC);
  printf("with MSG_CMSG_CLOEXEC: %d\n", closes_on_exec(other.files[0]));

  int twice[] = {own, own};
  must(send_files(over[0], "x", twice, 2), "sendmsg");
  struct parcel both = take_all(over[1]);
  printf("the same file twice: %d numbers, apart: %d\n", both.count, both.files[0] != both.files[1]);
}

static void order(void) {
  joined();
  int file = must(open("/dev/null", O_RDONLY), "/dev/null");
  int two[] = {file, file};
  must(send(over[0], "ab", 2, 0), "send");
  must(send_file(over[0], "cd", file), "sendmsg");
  must(send(over[0], "ef", 2, 0), "send");
  must(send_files(over[0], "gh", two, 2), "sendmsg");
  must(send(over[0], "ij", 2, 0), "send");
  close(over[0]);
  for (int at = 0; at < 4; at++) show("next", take_all(over[1]));

  joined();
  must(send_file(over[0], "abcd", file), "sendmsg");
  must(send_files(over[0], "efgh", two, 2), "sendmsg");
  show("two bytes", take(over[1], 2, MOST_FILES, 0));
  show("the rest", take_all(over[1]));

  must(send_file(over[0], "abcd", file), "sendmsg");
  must(send_files(over[0], "efgh", two, 2), "sendmsg");
  show("all eight, MSG_WAITALL", take(over[1], 8, MOST_FILES, MSG_WAITALL));
}

static void cut(void) {
  joined();
  struct witness pipes[] = {witness(), witness(), witness()};
  int files[] = {pipes[0].writer, pipes[1].writer, pipes[2].writer};
  must(send_files(over[0], "x", files, 3), "sendmsg");
  for (int at = 0; at < 3; at++) close(files[at]);
  struct parcel got = take(over[1], ROOM, 1, 0);
  show("room for one of three", got);
  printf("the pipes: %s, %s, %s\n", is_now(pipes[0]), is_now(pipes[1]), is_now(pipes[2]));

  struct witness pipe = witness();
  must(send_file(over[0], "abcd", pipe.writer), "sendmsg");
  close(pipe.writer);
  show("room for none", take(over[1], 2, 0, 0));
  printf("the pipe: %s\n", is_now(pipe));
  show("the bytes behind it", take_all(over[1]));

  pipe = witness();
  must(send_file(over[0], "x", pipe.writer), "sendmsg");
  close(pipe.writer);
  char byte;
  printf("read: %s", answer(read(over[1], &byte, 1)));
  printf(", the pipe: %s\n", is_now(pipe));
}

static void peeks(void) {
  joined();
  struct witness pipe = witness();
  must(send_file(over[0], "abc", pipe.writer), "sendmsg");
  close(pipe.writer);
  struct parcel first = take(over[1], ROOM, 1, MSG_PEEK);
  struct parcel second = take(over[1], ROOM, 1, MSG_PEEK);
  struct parcel last = take_all(over[1]);
  show("peek", first);
  show("again", second);
  show("take", last);
  close(first.files[0]);
  close(last.files[0]);
  printf("the pipe with one left: %s", is_now(pipe));
  printf(", it works: %d", goes(second.files[0], pipe.reader));
  close(second.files[0]);
  printf(", with none: %s\n", is_now(pipe));
}

/* A peek that has too little room says so, and still takes nothing away. */
static void cut_peeks(void) {
  joined();
  struct witness one = witness(), two = witness();
  int files[] = {one.writer, two.writer};
  must(send_files(over[0], "ab", files, 2), "sendmsg");
  close(one.writer);
  close(two.writer);
  struct parcel got = take(over[1], ROOM, 1, MSG_PEEK);
  show("a peek with room for one of two", got);
  if (got.count == 1) close(got.files[0]);
  show("a peek with room for none", take(over[1], ROOM, 0, MSG_PEEK));
  printf("the pipes: %s, %s\n", is_now(one), is_now(two));
  show("both are still there", take_all(over[1]));
}

/* A long message goes as far as there is room. Its files go with the first byte, or not at all. */
enum { LONG = 1 << 20 };
static ssize_t send_long(int file) {
  static char big[LONG];
  union control control;
  memset(&control, 0, sizeof control);
  control.first = (struct cmsghdr){.cmsg_len = CMSG_LEN(sizeof(int)), .cmsg_level = SOL_SOCKET, .cmsg_type = SCM_RIGHTS};
  memcpy(CMSG_DATA(&control.first), &file, sizeof(int));
  struct iovec part = {big, sizeof big};
  struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1};
  message.msg_control = &control;
  message.msg_controllen = CMSG_SPACE(sizeof(int));
  return sendmsg(over[0], &message, MSG_DONTWAIT);
}
static void partly(void) {
  joined();
  struct witness pipe = witness(), late = witness();
  ssize_t sent = send_long(pipe.writer);
  close(pipe.writer);
  printf("only a part of it went: %d", sent > 0 && sent < LONG);
  while (send(over[0], "", 1, MSG_DONTWAIT) == 1) sent++;
  must(fcntl(over[0], F_SETFL, O_NONBLOCK), "F_SETFL");
  printf(", another one with a file: %s", answer(send_file(over[0], "x", late.writer)));
  close(late.writer);
  printf(", its pipe: %s\n", is_now(late));

  struct parcel first = take_all(over[1]);
  printf("files with the first bytes: %d", first.count);
  ssize_t came = first.length;
  int more = 0;
  while (came < sent) {
    struct parcel got = take_all(over[1]);
    if (got.length <= 0) break;
    came += got.length;
    more += got.count;
  }
  printf(", with the others: %d, all bytes came: %d", more, came == sent);
  if (first.count == 1) close(first.files[0]);
  printf(", the pipe: %s\n", is_now(pipe));
}

static ssize_t in_two_headers(int first, int second) {
  union control control;
  memset(&control, 0, sizeof control);
  struct iovec part = {"x", 1};
  struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1};
  message.msg_control = &control;
  message.msg_controllen = 2 * CMSG_SPACE(sizeof(int));
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  *header = (struct cmsghdr){.cmsg_len = CMSG_LEN(sizeof(int)), .cmsg_level = SOL_SOCKET, .cmsg_type = SCM_RIGHTS};
  memcpy(CMSG_DATA(header), &first, sizeof(int));
  struct cmsghdr *next = (struct cmsghdr *)(control.bytes + CMSG_SPACE(sizeof(int)));
  *next = *header;
  memcpy(CMSG_DATA(next), &second, sizeof(int));
  return sendmsg(over[0], &message, 0);
}
static void limits(void) {
  joined();
  struct witness pipe = witness();
  int bad[] = {pipe.writer, -1};
  printf("a number that isn't open: %s", answer(send_files(over[0], "x", bad, 2)));
  close(pipe.writer);
  printf(", the pipe: %s", is_now(pipe));
  printf(", what came: %s\n", answer(recv(over[1], bad, 1, MSG_DONTWAIT)));

  int file = must(open("/dev/null", O_WRONLY), "/dev/null");
  int many[MOST_FILES + 1];
  for (int at = 0; at <= MOST_FILES; at++) many[at] = file;
  printf("%d files: %s\n", MOST_FILES + 1, answer(send_files(over[0], "x", many, MOST_FILES + 1)));
  must(send_files(over[0], "x", many, MOST_FILES), "as many files as fit");
  struct parcel got = take_all(over[1]);
  int right = 0;
  for (int at = 0; at < got.count; at++) right += write(got.files[at], "x", 1) == 1;
  printf("%d files: %d came, %d are right\n", MOST_FILES, got.count, right);
  for (int at = 0; at < got.count; at++) close(got.files[at]);

  must(in_two_headers(file, file), "two headers");
  printf("in two headers: %d came\n", take_all(over[1]).count);
  pipe = witness();
  printf("without a byte: %s", answer(send_file(over[0], "", pipe.writer)));
  close(pipe.writer);
  printf(", the pipe: %s\n", is_now(pipe));

  pipe = witness();
  close(over[1]);
  printf("nobody there: %s", answer(send_file(over[0], "x", pipe.writer)));
  close(pipe.writer);
  printf(", the pipe: %s\n", is_now(pipe));
}

/* The numbers of the process are used up. */
static int last_number(int file) {
  int last = -1;
  for (int got; (got = dup(file)) >= 0;) last = got;
  if (errno != EMFILE) give_up("dup");
  return last;
}
/* Linux holds the files that all programs of a user have on their way against this limit, so it goes down after the sending. */
static void crowded(void) {
  joined();
  struct witness pipes[] = {witness(), witness(), witness()};
  int files[] = {pipes[0].writer, pipes[1].writer};
  must(send_files(over[0], "x", files, 2), "sendmsg");
  must(send_file(over[0], "y", pipes[2].writer), "sendmsg");
  for (int at = 0; at < 3; at++) close(pipes[at].writer);
  struct rlimit few = {128, 128};
  must(setrlimit(RLIMIT_NOFILE, &few), "setrlimit");
  int last = last_number(over[0]);
  close(last);
  struct parcel got = take_all(over[1]);
  show("one number is free", got);
  printf("it is that one: %d", got.files[0] == last);
  printf(", the pipes: %s, %s\n", is_now(pipes[0]), is_now(pipes[1]));
  show("no number is free", take_all(over[1]));
  printf("the pipe: %s\n", is_now(pipes[2]));
}

static void waits(void) {
  joined();
  struct witness ready = witness(), pipe = witness();
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    close(over[0]);
    close(pipe.writer);
    tell(ready.writer);
    struct parcel got = take_all(over[1]);
    show("the one that waited", got);
    must(write(got.files[0], "from the child", 14), "write");
    tell(ready.writer);
    int events = waits_for(over[1], POLLIN, PATIENCE_MS);
    printf("poll: %d, ", events == POLLIN);
    show("then", take_all(over[1]));
    _exit(0);
  }
  close(over[1]);
  hear(ready.reader);
  rest();
  must(send_file(over[0], "x", pipe.writer), "sendmsg");
  hear(ready.reader);
  rest();
  must(send_file(over[0], "y", pipe.writer), "sendmsg");
  close(pipe.writer);
  printf("the child %s\n", end_of(child));
  char text[ROOM + 1] = {0};
  must(read(pipe.reader, text, ROOM), "read");
  printf("through the pipe: %s, which is %s now\n", text, is_now(pipe));
}

static struct parcel through(int from, int to, int file) {
  must(send_file(from, "x", file), "sendmsg");
  return take_all(to);
}
/* Only Unix sockets carry files. Linux leaves them out elsewhere and says nothing. */
static void elsewhere(void) {
  struct witness pipe = witness();
  int mine, other;
  other = a_tcp_connection(&mine);
  show("TCP", through(mine, other, pipe.writer));
  other = a_udp_socket(&mine);
  show("UDP", through(mine, other, pipe.writer));
  close(pipe.writer);
  printf("the pipe: %s\n", is_now(pipe));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"kinds", kinds}, {"datagram", datagram}, {"shares", shares},   {"order", order}, {"cut", cut},           {"peeks", peeks},
      {"limits", limits}, {"crowded", crowded}, {"waits", waits}, {"elsewhere", elsewhere},
      {"cut-peeks", cut_peeks}, {"partly", partly},
  };
  return count == 2 ? play(scenes, sizeof scenes / sizeof *scenes, args) : 2;
}

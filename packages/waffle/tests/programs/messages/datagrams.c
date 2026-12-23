/* Datagrams between programs on one computer: Unix sockets with SOCK_DGRAM. */
#include "messages.h"
#include <signal.h>
#include <sys/epoll.h>
#include <sys/time.h>

struct note {
  ssize_t length;
  int flags;
  struct address from;
  char text[ROOM + 1];
};
static struct note receive(int fd, size_t bytes, int flags) {
  struct note note = {.from = room_for_name()};
  struct iovec part = {note.text, bytes};
  struct msghdr message = {.msg_name = &note.from.any, .msg_namelen = note.from.length, .msg_iov = &part, .msg_iovlen = 1};
  note.length = recvmsg(fd, &message, flags);
  note.flags = message.msg_flags;
  note.from.length = message.msg_namelen;
  return note;
}
static void print(const char *what, struct note note) {
  if (note.length < 0) printf("%s: %s\n", what, error_name(errno));
  else
    printf("%s: \"%s\", %zd bytes%s, from %s\n", what, note.text, note.length, note.flags & MSG_TRUNC ? " (cut)" : "",
           text_of(&note.from));
}
static void next(const char *what, int fd) { print(what, receive(fd, ROOM, 0)); }
static const char *at_once(int fd) {
  char byte;
  return answer(recv(fd, &byte, 1, MSG_DONTWAIT));
}
static ssize_t says(int fd, const char *text) { return send(fd, text, strlen(text), 0); }

static void pairs(void) {
  int ends[2];
  pair_of(SOCK_DGRAM, ends);
  printf("nothing yet: %s", at_once(ends[1]));
  printf(", state: %s\n", state_of(ends[1]));
  must(says(ends[0], "one"), "send");
  must(says(ends[0], ""), "send");
  must(says(ends[0], "three"), "send");
  must(says(ends[1], "back"), "send");
  next("first", ends[1]);
  next("an empty one", ends[1]);
  next("third", ends[1]);
  next("the other way", ends[0]);
  must(says(ends[0], "abcdef"), "send");
  must(says(ends[0], "abcdef"), "send");
  must(says(ends[0], "next"), "send");
  print("peek", receive(ends[1], ROOM, MSG_PEEK));
  print("room for three", receive(ends[1], 3, 0));
  print("and its whole length", receive(ends[1], 3, MSG_TRUNC));
  next("what follows", ends[1]);

  must(says(ends[0], "last"), "send");
  close(ends[0]);
  printf("its peer is gone, state: %s\n", state_of(ends[1]));
  next("what it sent stays", ends[1]);
  printf("then: %s", at_once(ends[1]));
  printf(", state: %s\n", state_of(ends[1]));
  printf("to nobody: %s", answer(says(ends[1], "x")));
  printf(", again: %s\n", answer(says(ends[1], "x")));
}

static void names(void) {
  int server = bound(SOCK_DGRAM, at_path("server"));
  int named = bound(SOCK_DGRAM, at_path("./client"));
  int hidden = bound(SOCK_DGRAM, nowhere("client"));
  int nameless = socket_of(AF_UNIX, SOCK_DGRAM);
  struct address to = at_path("server");
  must(send_to(named, "a", to), "sendto");
  must(send_to(hidden, "b", to), "sendto");
  must(send_to(nameless, "c", to), "sendto");
  struct note note = receive(server, ROOM, 0);
  print("a path", note);
  must(send_to(server, "answer", note.from), "sendto");
  next("the answer", named);
  note = receive(server, ROOM, 0);
  print("in no folder", note);
  must(send_to(server, "answer", note.from), "sendto");
  next("the answer", hidden);
  note = receive(server, ROOM, 0);
  print("no name", note);
  printf("an answer to it: %s\n", answer(send_to(server, "answer", note.from)));

  must(send_to(named, "d", to), "sendto");
  close(named);
  unlink("client");
  next("the sender has left", server);
  char byte;
  must(send_to(hidden, "e", to), "sendto");
  struct address small = {.length = FAMILY_BYTES + 3};
  must(recvfrom(server, &byte, 1, 0, &small.any, &small.length), "recvfrom");
  printf("little room for the name: \"%.2s\" of %d\n", small.local.sun_path + 1, (int)(small.length - FAMILY_BYTES));

  unlink("server");
  printf("the file is gone: %s\n", answer(send_to(hidden, "x", to)));
  server = bound(SOCK_DGRAM, to);
  must(send_to(hidden, "f", to), "sendto");
  next("a new one with its name", server);
}

static void peers(void) {
  struct address to = at_path("server"), other = at_path("other"), mine = at_path("client");
  int server = bound(SOCK_DGRAM, to), second = bound(SOCK_DGRAM, other);
  int client = bound(SOCK_DGRAM, mine);
  printf("not connected: %s\n", answer(says(client, "x")));
  must(connect_to(client, to), "connect");
  must(says(client, "a"), "send");
  next("connected", server);
  struct address peer = peer_of(client);
  printf("its peer: %s\n", text_of(&peer));
  must(send_to(client, "b", other), "sendto");
  next("another address for one", second);
  printf("another sender: %s", answer(send_to(second, "x", mine)));
  printf(", its connect: %s\n", answer(connect_to(second, mine)));
  must(send_to(server, "c", mine), "sendto");
  next("the peer may", client);
  must(connect_to(client, other), "connect");
  must(says(client, "d"), "send");
  next("connected to another", second);
  struct address none = {.any = {.sa_family = AF_UNSPEC}, .length = FAMILY_BYTES};
  printf("undone: %s", answer(connect_to(client, none)));
  printf(", then: %s\n", answer(says(client, "x")));
  must(send_to(server, "e", mine), "sendto");
  next("anybody may again", client);
}

enum { FIT = 32768, HUGE = 10000000 };
static void refused(void) {
  static char big[HUGE];
  struct address to = at_path("server");
  int client = socket_of(AF_UNIX, SOCK_DGRAM), stream = socket_of(AF_UNIX, SOCK_STREAM);
  printf("no such file: %s\n", answer(send_to(client, "x", to)));
  close(must(open("file", O_CREAT | O_WRONLY, 0600), "open"));
  printf("a file: %s\n", answer(send_to(client, "x", at_path("file"))));
  listening(at_path("listener"));
  printf("a stream listener: %s", answer(send_to(client, "x", at_path("listener"))));
  printf(", connect: %s\n", answer(connect_to(client, at_path("listener"))));
  int server = bound(SOCK_DGRAM, to);
  printf("a stream to a datagram socket: %s\n", answer(connect_to(stream, to)));
  printf("listen: %s", answer(listen(server, 1)));
  printf(", accept: %s\n", answer(accept(server, NULL, NULL)));
  must(chmod("server", 0400), "chmod");
  printf("no permission to write: %s", answer(send_to(client, "x", to)));
  printf(", connect: %s\n", answer(connect_to(client, to)));
  must(chmod("server", 0200), "chmod");
  printf("only that one: %s\n", answer(send_to(client, "x", to)));
  must(mkdir("shut", 0700), "mkdir");
  bound(SOCK_DGRAM, at_path("shut/server"));
  must(chmod("shut", 0600), "chmod");
  printf("in a folder that is shut: %s\n", answer(send_to(client, "x", at_path("shut/server"))));
  /* Otherwise nobody can clean up. */
  must(chmod("shut", 0700), "chmod");
  must(connect_to(client, to), "connect");
  printf("%d bytes: %s", FIT, answer(send(client, big, FIT, 0)));
  printf(", %d bytes: %s\n", HUGE, answer(send(client, big, HUGE, 0)));
  close(server);
  printf("nobody holds it: %s\n", answer(says(client, "x")));
  printf("its file is there: %s\n", answer(send_to(client, "x", to)));
}

/* Numbered datagrams until no more fits. */
static int fill(int fd, int from) {
  for (int at = from;; at++) {
    if (send(fd, &at, sizeof at, MSG_DONTWAIT) == sizeof at) continue;
    if (errno != EAGAIN) give_up("send");
    return at;
  }
}
static int empty(int fd, int from) {
  for (int at = from, got;; at++) {
    if (recv(fd, &got, sizeof got, MSG_DONTWAIT) < 0) return at;
    if (got != at) give_up("a datagram is missing");
  }
}
static void fills(const char *what, int from, int to) {
  int count = fill(from, 0);
  printf("%s, more than one fits: %d, state: %s\n", what, count > 1, state_of(from));
  int came = empty(to, 0);
  printf("all come: %d, state: %s\n", came == count, state_of(from));
}
enum { NUMBERS = 3000 };
static void full(void) {
  int ends[2];
  pair_of(SOCK_DGRAM, ends);
  fills("a pair", ends[0], ends[1]);
  int server = bound(SOCK_DGRAM, at_path("server"));
  int client = connected(SOCK_DGRAM, at_path("server"));
  fills("a client", client, server);

  pid_t child = must(fork(), "fork");
  if (child == 0) {
    for (int at = 0; at < NUMBERS; at++) must(send(client, &at, sizeof at, 0), "send");
    _exit(0);
  }
  int right = 0;
  for (int got; right < NUMBERS && recv(server, &got, sizeof got, 0) == sizeof got && got == right;) right++;
  printf("a sender that waits for room: %d of %d in order, it %s\n", right, NUMBERS, end_of(child));

  struct timeval soon = {.tv_usec = 1000 * AT_REST_MS};
  must(setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &soon, sizeof soon), "SO_SNDTIMEO");
  int first = fill(client, 0);
  printf("with a time limit: %s\n", answer(send(client, &first, sizeof first, 0)));
}
/* The one who waits for room has to hear that there won't be any. */
static void full_and_gone(void) {
  int server = bound(SOCK_DGRAM, at_path("server"));
  int client = connected(SOCK_DGRAM, at_path("server"));
  int ready[2];
  must(pipe(ready), "pipe");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    close(server);
    fill(client, 0);
    tell(ready[1]);
    printf("the sender that waits: %s\n", answer(says(client, "x")));
    _exit(0);
  }
  hear(ready[0]);
  rest();
  close(server);
  printf("it %s\n", end_of(child));
}

/* `poll` says that there is room. Then the longest datagram has to go, however much lies there already. */
enum { NEAR = 400 };
static void promised(void) {
  static char big[FIT];
  int server = bound(SOCK_DGRAM, at_path("server")), client = connected(SOCK_DGRAM, at_path("server"));
  int kept = 0, broken = 0;
  for (int size = FIT - NEAR; size <= FIT; size++) {
    must(send(client, big, size, 0), "send");
    while (waits_for(client, POLLOUT, 0) & POLLOUT && send(client, big, FIT, MSG_DONTWAIT) == FIT) kept++;
    broken += (waits_for(client, POLLOUT, 0) & POLLOUT) != 0;
    while (recv(server, big, 1, MSG_DONTWAIT) >= 0) continue;
  }
  printf("poll says yes and the longest goes: %d, it doesn't go: %d\n", kept > 0, broken);
}
/*
 * Until its peer has no room for `client`. On Linux a sender has a limit of its own too, and that isn't meant here, so others
 * fill the queue.
 */
static void crowd(int client) {
  int count = 0;
  while (waits_for(client, POLLOUT, 0) & POLLOUT) {
    int other = connected(SOCK_DGRAM, at_path("server")), before = count;
    count = fill(other, before);
    if (count == before) give_up("poll says yes, and nothing goes");
    close(other);
  }
}
/* Another process changes something while this one waits until it can send. The two of them have the same sockets. */
static pid_t later(void (*change)(int client, int server), int client, int server) {
  pid_t child = must(fork(), "fork");
  if (child != 0) return child;
  rest();
  change(client, server);
  _exit(0);
}
static void makes_room(int client, int server) {
  (void)client;
  empty(server, 0);
}
static void takes_another(int client, int server) {
  (void)server;
  must(connect_to(client, at_path("other")), "connect");
}
static void woken(const char *what, void (*change)(int client, int server), int is_watched) {
  unlink("server"), unlink("other");
  int server = bound(SOCK_DGRAM, at_path("server")), other = bound(SOCK_DGRAM, at_path("other"));
  int client = connected(SOCK_DGRAM, at_path("server")), watch = must(epoll_create1(0), "epoll_create1");
  struct epoll_event event = {.events = EPOLLOUT};
  must(epoll_ctl(watch, EPOLL_CTL_ADD, client, &event), "epoll_ctl");
  crowd(client);
  printf("%s, %s: %s", what, is_watched ? "epoll" : "poll", state_of(client));
  pid_t child = later(change, client, server);
  printf(", then %s", is_watched ? is_woken(watch, POLLIN) : is_woken(client, POLLOUT));
  printf(", it %s\n", end_of(child));
  close(server), close(other), close(client), close(watch);
}
static void waits_for_room(void) {
  for (int is_watched = 0; is_watched < 2; is_watched++) {
    woken("the peer reads", makes_room, is_watched);
    woken("another peer has room", takes_another, is_watched);
  }
}

static void with_files(void) {
  int ends[2];
  pair_of(SOCK_DGRAM, ends);
  struct witness one = witness(), two = witness();
  must(send_file(ends[0], "a", one.writer), "sendmsg");
  must(says(ends[0], "b"), "send");
  must(send_file(ends[0], "", two.writer), "sendmsg");
  close(one.writer);
  close(two.writer);
  struct parcel first = take_all(ends[1]);
  show("first", first);
  show("second", take_all(ends[1]));
  struct parcel third = take_all(ends[1]);
  show("no byte", third);
  close(first.files[0]);
  close(third.files[0]);
  printf("the pipes: %s, %s\n", is_now(one), is_now(two));

  one = witness(), two = witness();
  must(send_file(ends[0], "c", one.writer), "sendmsg");
  must(send_file(ends[0], "d", two.writer), "sendmsg");
  close(one.writer);
  close(two.writer);
  char byte;
  must(read(ends[1], &byte, 1), "read");
  printf("read leaves them out: %s, %s", is_now(one), is_now(two));
  close(ends[1]);
  printf(", and then nobody can: %s\n", is_soon(two));

  int alone = bound(SOCK_DGRAM, at_path("alone"));
  must(connect_to(alone, at_path("alone")), "connect");
  one = witness();
  int files[] = {alone, one.writer};
  must(send_files(alone, "x", files, 2), "sendmsg");
  close(one.writer);
  close(alone);
  printf("a socket that sent itself to itself: %s\n", is_soon(one));
}

static void shut(void) {
  int ends[2];
  pair_of(SOCK_DGRAM, ends);
  must(says(ends[1], "before"), "send");
  must(shutdown(ends[0], SHUT_WR), "shutdown");
  printf("SHUT_WR, send: %s", answer(says(ends[0], "x")));
  printf(", the other: %s\n", answer(says(ends[1], "x")));
  must(shutdown(ends[0], SHUT_RD), "shutdown");
  next("SHUT_RD, what was there", ends[0]);
  next("and more", ends[0]);
  next("and then", ends[0]);
  printf("the other: %s\n", answer(says(ends[1], "x")));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"pairs", pairs}, {"names", names},        {"peers", peers},      {"refused", refused},
      {"full", full},   {"gone", full_and_gone}, {"files", with_files}, {"shut", shut},
      {"promised", promised}, {"woken", waits_for_room},
  };
  return count == 2 ? play(scenes, sizeof scenes / sizeof *scenes, args) : 2;
}

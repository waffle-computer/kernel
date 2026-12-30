/* Who is at the other end of a Unix stream: its name, and its process. */
#include "messages.h"
#include <signal.h>

static const char *named(struct address name) { return text_of(&name); }
struct welcome {
  int fd;
  struct address name;
};
static struct welcome welcome(int listener) {
  struct welcome one = {.name = room_for_name()};
  one.fd = must(accept(listener, &one.name.any, &one.name.length), "accept");
  return one;
}

static void names(void) {
  int listener = listening(at_path("listener"));
  static const char *const paths[] = {"client", "./other", "/work/third"};
  for (int at = 0; at < 3; at++) {
    int client = bound(SOCK_STREAM, at_path(paths[at]));
    must(connect_to(client, at_path("./listener")), "connect");
    struct welcome one = welcome(listener);
    printf("accept: %s, getpeername: %s", text_of(&one.name), named(peer_of(one.fd)));
    printf(", its own: %s, its peer: %s\n", named(name_of(one.fd)), named(peer_of(client)));
    close(client);
    close(one.fd);
  }
  int client = bound(SOCK_STREAM, nowhere("hidden"));
  must(connect_to(client, at_path("listener")), "connect");
  struct address small = {.length = FAMILY_BYTES + 3};
  int served = must(accept(listener, &small.any, &small.length), "accept");
  printf("in no folder: %s", named(peer_of(served)));
  printf(", little room: \"%.2s\" of %d\n", small.local.sun_path + 1, (int)(small.length - FAMILY_BYTES));

  close(client);
  printf("after it has left: %s\n", named(peer_of(served)));
  client = bound(SOCK_STREAM, at_path("short"));
  must(connect_to(client, at_path("listener")), "connect");
  close(client);
  unlink("short");
  struct welcome one = welcome(listener);
  printf("left before accept: %s\n", text_of(&one.name));
}
static void nameless(void) {
  int listener = listening(nowhere("listener"));
  int client = connected(SOCK_STREAM, nowhere("listener"));
  struct welcome one = welcome(listener);
  printf("accept: %s, %d bytes", text_of(&one.name), (int)one.name.length);
  printf(", getpeername: %s, getsockname of the client: %s\n", named(peer_of(one.fd)), named(name_of(client)));
  printf("its family is right: %d\n", one.name.any.sa_family == AF_UNIX);
  must(bind_to(client, at_path("later")), "bind");
  printf("a name that came later: %s\n", named(peer_of(one.fd)));
  int ends[2];
  pair_of(SOCK_STREAM, ends);
  printf("a pair: %s, %s\n", named(name_of(ends[0])), named(peer_of(ends[0])));
}

/* The numbers of processes differ from run to run, so this says whose it is. */
static void whose(const char *what, int fd, pid_t first, pid_t child) {
  struct ucred who = {0};
  socklen_t length = sizeof who;
  must(getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &who, &length), "SO_PEERCRED");
  if (length != sizeof who) printf("unexpected size: %u\n", (unsigned)length);
  const char *name = "somebody else";
  if (who.pid == first) name = "the first process";
  if (who.pid == child) name = "its child";
  if (who.pid == 0) name = "nobody";
  printf("%s: %s, user %d, group %d\n", what, name, (int)who.uid, (int)who.gid);
}

static void short_credentials(int fd) {
  struct ucred expected = {.pid = getpid(), .uid = getuid(), .gid = getgid()};
  for (socklen_t room = 0; room < sizeof expected; room++) {
    unsigned char bytes[sizeof expected], prefix[sizeof expected];
    memset(bytes, 0xa5, sizeof bytes);
    memcpy(prefix, bytes, sizeof bytes);
    memcpy(prefix, &expected, room);
    socklen_t length = room;
    must(getsockopt(fd, SOL_SOCKET, SO_PEERCRED, bytes, &length), "short SO_PEERCRED");
    if (length != room || memcmp(bytes, prefix, sizeof bytes)) printf("wrong prefix in %u bytes\n", (unsigned)room);
  }
}

static void inherited_listener(int listener, pid_t child) {
  pid_t self = getpid();
  whose("the listener", listener, self, child);
  int client = connected(SOCK_STREAM, at_path("inherited"));
  whose("before accept", client, self, child);
  must(listen(listener, 4), "listen again");
  int served = must(accept(listener, NULL, NULL), "accept");
  whose("after accept", client, self, child);
  whose("accepted after listening again", served, self, child);
  int next = connected(SOCK_STREAM, at_path("inherited"));
  whose("the next connection", next, self, child);
}

static void without_credentials(pid_t child) {
  pid_t self = getpid();
  whose("unconnected", socket_of(AF_UNIX, SOCK_STREAM), self, child);
  struct address local = {.four = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)},
                          .length = sizeof local.four};
  int listener = listening(local);
  int client = connected(SOCK_STREAM, name_of(listener));
  int served = must(accept(listener, NULL, NULL), "TCP accept");
  whose("TCP client", client, self, child);
  whose("TCP server", served, self, child);
}

static void credentials(void) {
  pid_t self = getpid();
  int ends[2], ready[2], done[2];
  int listener = listening(at_path("listener"));
  int inherited = bound(SOCK_STREAM, at_path("inherited"));
  pair_of(SOCK_STREAM, ends);
  short_credentials(ends[0]);
  must(pipe(ready), "pipe");
  must(pipe(done), "pipe");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    must(listen(inherited, 4), "listen in child");
    whose("the child's end of a pair from before", ends[1], self, getpid());
    int client = connected(SOCK_STREAM, at_path("listener"));
    whose("its connection leads to", client, self, getpid());
    tell(ready[1]);
    hear(done[0]);
    _exit(0);
  }
  hear(ready[0]);
  int served = must(accept(listener, NULL, NULL), "accept");
  whose("the connection comes from", served, self, child);
  tell(done[1]);
  printf("it %s\n", end_of(child));
  whose("and still does", served, self, child);
  inherited_listener(inherited, child);
  without_credentials(child);
}

int main(int count, char **args) {
  static const struct scene scenes[] = {{"names", names}, {"nameless", nameless}, {"credentials", credentials}};
  return count == 2 ? play(scenes, sizeof scenes / sizeof *scenes, args) : 2;
}

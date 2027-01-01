/* The addresses and the options of a socket, as the calls that ask for them give them. */
#include "common.h"
#include <netinet/tcp.h>
#include <signal.h>

static int number_of(int fd, int level, int option) {
  int value = -1;
  socklen_t length = sizeof value;
  return getsockopt(fd, level, option, &value, &length) == 0 ? value : -errno;
}
static void in_family(int family) {
  struct address to = family == AF_INET ? here(0) : here_six(0);
  int server = listening(to, 1), client = must(connected(name_of(server)), "connect");
  struct address from = {.length = sizeof from.six}, own = name_of(client), peer = peer_of(client);
  int taken = must(accept(server, &from.any, &from.length), "accept");
  printf("%s: family %d, ", family == AF_INET ? "IPv4" : "IPv6", from.any.sa_family == family && own.any.sa_family == family);
  printf("lengths %d, ", from.length == to.length && own.length == to.length && peer.length == to.length);
  printf("accept names the client: %d, ", memcmp(&from, &own, to.length) == 0);
  struct address other = name_of(taken);
  printf("both ends agree: %d\n", memcmp(&peer, &other, to.length) == 0);
}
/* With too little room, the name is cut, and its whole length is told. */
static void cut_name(const char *what, int fd, socklen_t room) {
  unsigned char name[sizeof(struct sockaddr_storage)];
  memset(name, 0xee, sizeof name);
  socklen_t length = room;
  must(getsockname(fd, (struct sockaddr *)name, &length), "getsockname");
  printf("%s with room for %d: %d, the next byte is untouched: %d\n", what, (int)room, (int)length, name[room] == 0xee);
}
static void addresses(void) {
  in_family(AF_INET);
  in_family(AF_INET6);
  int four = listening(here(0), 1), local = listening(at_path("name"), 1), pair[2];
  cut_name("IPv4", four, 1);
  cut_name("IPv4", four, 0);
  cut_name("a path", local, 4);
  must(socketpair(AF_UNIX, SOCK_STREAM, 0, pair), "socketpair");
  /* Only the family, because it has no name. */
  printf("a pair: %d and %d bytes\n", (int)name_of(pair[0]).length, (int)peer_of(pair[0]).length);
  struct address short_one = here(0), elsewhere = here(0);
  short_one.length = 4;
  elsewhere.four.sin_addr.s_addr = htonl(0x08080808);
  printf("too short a name: %s, ", answer(bind_to(socket_of(AF_INET, SOCK_STREAM), short_one)));
  printf("not of this machine: %s\n", answer(bind_to(socket_of(AF_INET, SOCK_STREAM), elsewhere)));
}
static void lingers(void) {
  struct linger linger = {1, 7}, read_back = {0};
  socklen_t length = sizeof read_back;
  int fd = socket_of(AF_INET, SOCK_STREAM);
  must(setsockopt(fd, SOL_SOCKET, SO_LINGER, &linger, sizeof linger), "setsockopt");
  must(getsockopt(fd, SOL_SOCKET, SO_LINGER, &read_back, &length), "getsockopt");
  printf("SO_LINGER: %d %d\n", read_back.l_onoff, read_back.l_linger);
}
static void other_family(void) {
  int refused = connect_to(socket_of(AF_INET, SOCK_STREAM), here_six(1)) < 0 && errno == EAFNOSUPPORT;
  printf("an IPv4 socket refuses an IPv6 address: %d, ", refused);
  int local = socket_of(AF_UNIX, SOCK_STREAM);
  printf("and a unix socket TCP_NODELAY: %d\n", number_of(local, IPPROTO_TCP, TCP_NODELAY) == -EOPNOTSUPP);
}
/* With room for one byte, an option gives one. */
static void cut_option(void) {
  const int options[] = {SO_TYPE, SO_DOMAIN}, wanted[] = {SOCK_STREAM, AF_INET};
  int fd = socket_of(AF_INET, SOCK_STREAM);
  for (int at = 0; at < 2; at++) {
    unsigned char value[2] = {0xee, 0xee};
    socklen_t length = 1;
    must(getsockopt(fd, SOL_SOCKET, options[at], value, &length), "getsockopt");
    printf("%s: %d byte, right %d%s", at ? "SO_DOMAIN" : "SO_TYPE", (int)length, value[0] == wanted[at] && value[1] == 0xee, at ? "\n" : ", ");
  }
}
static void facts(void) {
  int stream = socket_of(AF_INET, SOCK_STREAM), six = socket_of(AF_INET6, SOCK_DGRAM), local = socket_of(AF_UNIX, SOCK_STREAM);
  printf("type %d, domain %d, protocol %d\n",
         number_of(stream, SOL_SOCKET, SO_TYPE) == SOCK_STREAM && number_of(six, SOL_SOCKET, SO_TYPE) == SOCK_DGRAM,
         number_of(stream, SOL_SOCKET, SO_DOMAIN) == AF_INET && number_of(six, SOL_SOCKET, SO_DOMAIN) == AF_INET6 &&
             number_of(local, SOL_SOCKET, SO_DOMAIN) == AF_UNIX,
         number_of(stream, SOL_SOCKET, SO_PROTOCOL) == IPPROTO_TCP && number_of(six, SOL_SOCKET, SO_PROTOCOL) == IPPROTO_UDP);
  printf("listens: %d", number_of(stream, SOL_SOCKET, SO_ACCEPTCONN));
  must(bind_to(stream, here(0)), "bind");
  must(listen(stream, 1), "listen");
  printf(", then %d\n", number_of(stream, SOL_SOCKET, SO_ACCEPTCONN));
  const struct {
    const char *name;
    int level, option;
  } flags[] = {{"SO_REUSEADDR", SOL_SOCKET, SO_REUSEADDR}, {"SO_KEEPALIVE", SOL_SOCKET, SO_KEEPALIVE}, {"TCP_NODELAY", IPPROTO_TCP, TCP_NODELAY}};
  int fd = socket_of(AF_INET, SOCK_STREAM), on = 5;
  for (size_t at = 0; at < sizeof flags / sizeof *flags; at++) {
    printf("%s: %d, ", flags[at].name, number_of(fd, flags[at].level, flags[at].option));
    must(setsockopt(fd, flags[at].level, flags[at].option, &on, sizeof on), "setsockopt");
    printf("then %d\n", number_of(fd, flags[at].level, flags[at].option));
  }
  set_number(fd, SO_RCVBUF, 32 * KIB);
  set_number(fd, SO_SNDBUF, 32 * KIB);
  printf("buffers of at least that: %d\n", number_of(fd, SOL_SOCKET, SO_RCVBUF) >= 32 * KIB && number_of(fd, SOL_SOCKET, SO_SNDBUF) >= 32 * KIB);
  printf("an option that nobody knows: %s, ", answer(setsockopt(fd, SOL_SOCKET, 9999, &on, sizeof on)));
  printf("too short a value: %s, ", answer(setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &on, 1)));
  int ends[2];
  must(pipe(ends), "pipe");
  printf("on a pipe: %s\n", answer(setsockopt(ends[0], SOL_SOCKET, SO_KEEPALIVE, &on, sizeof on)));
}
/* Whoever is taken has what was set for its listener, and a change of the listener later is not for it. */
static void of_listener(void) {
  int server = listening(here(0), 1), on = 1, off = 0;
  must(setsockopt(server, IPPROTO_TCP, TCP_NODELAY, &on, sizeof on), "setsockopt");
  set_number(server, SO_KEEPALIVE, 1);
  int client = must(connected(name_of(server)), "connect");
  int taken = must(accept(server, NULL, NULL), "accept");
  must(setsockopt(server, IPPROTO_TCP, TCP_NODELAY, &off, sizeof off), "setsockopt");
  set_number(server, SO_KEEPALIVE, 0);
  printf("taken: TCP_NODELAY %d, ", number_of(taken, IPPROTO_TCP, TCP_NODELAY));
  printf("SO_KEEPALIVE %d, ", number_of(taken, SOL_SOCKET, SO_KEEPALIVE));
  printf("the client: %d %d\n", number_of(client, IPPROTO_TCP, TCP_NODELAY), number_of(client, SOL_SOCKET, SO_KEEPALIVE));
}
/* Over a unix socket the one that is taken has none of these, whatever its listener has. */
static void of_unix_listener(void) {
  static const int times[] = {SO_RCVTIMEO, SO_SNDTIMEO};
  int server = listening(nowhere("options", 7), 1);
  struct linger linger = {1, 7};
  struct timeval time;
  set_number(server, SO_REUSEADDR, 1);
  set_number(server, SO_KEEPALIVE, 1);
  set_number(server, SO_BROADCAST, 1);
  must(setsockopt(server, SOL_SOCKET, SO_LINGER, &linger, sizeof linger), "setsockopt");
  for (int which = 0; which < 2; which++) set_time(server, times[which], 7000);
  must(connected(nowhere("options", 7)), "connect");
  int taken = must(accept(server, NULL, NULL), "accept");
  socklen_t length = sizeof linger;
  must(getsockopt(taken, SOL_SOCKET, SO_LINGER, &linger, &length), "getsockopt");
  printf("taken: SO_REUSEADDR %d, SO_KEEPALIVE %d, ", number_of(taken, SOL_SOCKET, SO_REUSEADDR), number_of(taken, SOL_SOCKET, SO_KEEPALIVE));
  printf("SO_BROADCAST %d, SO_LINGER %d %d, times", number_of(taken, SOL_SOCKET, SO_BROADCAST), linger.l_onoff, linger.l_linger);
  for (int which = 0; which < 2; which++) {
    length = sizeof time;
    must(getsockopt(taken, SOL_SOCKET, times[which], &time, &length), "getsockopt");
    printf(" %d", (int)time.tv_sec);
  }
  puts("");
}
/* A call for no bytes at all. */
static void nothing(const char *kind) {
  int ends[2];
  char what = 0;
  connection(kind, ends);
  printf("%s: receive when nothing is there: %s, ", kind, answer(recv(ends[0], &what, 0, MSG_DONTWAIT)));
  printf("send: %s, ", answer(send(ends[1], "", 0, 0)));
  tell(ends[1], 'x');
  waits_for(ends[0], POLLIN, PATIENCE_MS);
  printf("when something is: %s, ", answer(recv(ends[0], &what, 0, MSG_DONTWAIT)));
  printf("it stays: %c, ", hear(ends[0]));
  close(ends[1]);
  waits_for(ends[0], POLLIN, PATIENCE_MS);
  printf("at the end: %s\n", answer(recv(ends[0], &what, 0, MSG_DONTWAIT)));
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "addresses") == 0) addresses();
  if (strcmp(scene, "other-family") == 0) other_family();
  if (strcmp(scene, "linger") == 0) lingers();
  if (strcmp(scene, "cut") == 0) cut_option();
  if (strcmp(scene, "facts") == 0) facts();
  if (strcmp(scene, "listener") == 0) of_listener();
  if (strcmp(scene, "unix-listener") == 0) of_unix_listener();
  if (strcmp(scene, "nothing") == 0) nothing(args[2]);
  return 0;
}

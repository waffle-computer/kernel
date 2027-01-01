/* Datagrams on this machine: who sent them, how much of them one receive gives, and who a connected socket hears. */
#include "common.h"
#include <signal.h>

/* A datagram and its headers are at most 64 KiB, and the header of IPv6 doesn't count. */
enum { MOST = 65507, MOST_SIX = 65527, SMALL_BUFFER = 8 * KIB, PIECE = KIB, FLOOD = 100 };
static unsigned char bytes[64 * KIB + 1], got[64 * KIB + 1];

static int bound(struct address to) {
  int fd = socket_of(to.any.sa_family, SOCK_DGRAM);
  must(bind_to(fd, to), "bind");
  return fd;
}
static const char *sends(int fd, const char *text, struct address to) {
  return answer(sendto(fd, text, strlen(text), 0, &to.any, to.length));
}
static const char *arrives(int fd) {
  static char text[2][32];
  static int next;
  char *said = text[next++ % 2];
  memset(said, 0, sizeof *text);
  if (!comes(fd, PATIENCE_MS)) return "nothing";
  if (recv(fd, said, sizeof *text - 1, 0) < 0) return error_name(errno);
  return said;
}
static int is_quiet(int fd) {
  char what;
  return recv(fd, &what, 1, MSG_DONTWAIT | MSG_PEEK) < 0 && errno == EAGAIN;
}
static int number_of(int fd, int option) {
  int value = -1;
  socklen_t length = sizeof value;
  must(getsockopt(fd, SOL_SOCKET, option, &value, &length), "getsockopt");
  return value;
}
/* A closed port that was somebody's a moment ago. Nobody else is on this machine. */
static int free_port(void) {
  int fd = bound(here(0)), port = port_of(name_of(fd));
  close(fd);
  return port;
}

static void rules(void) {
  int fd = socket_of(AF_INET, SOCK_DGRAM);
  printf("its type is right: %d, no listener: %d, ", number_of(fd, SO_TYPE) == SOCK_DGRAM, number_of(fd, SO_ACCEPTCONN) == 0);
  printf("listen: %s, ", answer(listen(fd, 1)));
  printf("accept: %s, ", answer(accept(fd, NULL, NULL)));
  printf("shutdown: %s, ", answer(shutdown(fd, SHUT_RD)));
  printf("to nobody: %s\n", answer(send(fd, "x", 1, 0)));
  printf("a stream of UDP: %d, ", socket(AF_INET, SOCK_STREAM, IPPROTO_UDP) < 0 && errno == EPROTONOSUPPORT);
  printf("datagrams of TCP: %d\n", socket(AF_INET, SOCK_DGRAM, IPPROTO_TCP) < 0 && errno == EPROTONOSUPPORT);
}
static void records(void) {
  int server = bound(here(0)), client = bound(here(0));
  struct address to = name_of(server), from = {.length = sizeof from.six};
  char some[16] = {0};
  sends(client, "a long record", to);
  sends(client, "", to);
  sends(client, "last", to);
  comes(server, PATIENCE_MS);
  ssize_t count = recvfrom(server, some, 4, MSG_PEEK, &from.any, &from.length);
  printf("a look: %s %.4s, from the sender: %d, its address has %d bytes\n", answer(count), some,
         port_of(from) == port_of(name_of(client)), (int)from.length);
  printf("its whole length: %s, ", answer(recv(server, some, 4, MSG_PEEK | MSG_TRUNC)));
  printf("taken with room for four: %s, ", answer(recv(server, some, 4, 0)));
  comes(server, PATIENCE_MS);
  from.length = sizeof from.six;
  printf("the empty one: %s, ", answer(recvfrom(server, some, 4, 0, &from.any, &from.length)));
  printf("from the sender: %d, ", port_of(from) == port_of(name_of(client)));
  printf("%s, ", arrives(server));
  printf("then nothing: %d\n", is_quiet(server));
}
static void connections(void) {
  int server = bound(here(0)), other = bound(here(0)), port = free_port();
  int client = bound(here(port));
  struct address name = name_of(client);
  sends(other, "before", name);
  must(connect_to(client, name_of(server)), "connect");
  /* What came before stays. */
  printf("%s, ", arrives(client));
  sends(other, "from another", name);
  sends(server, "from the peer", name);
  printf("%s, ", arrives(client));
  printf("no more: %d, ", is_quiet(client));
  printf("send: %s, ", answer(send(client, "to the peer", 11, 0)));
  printf("%s, ", arrives(server));
  printf("to another: %s ", sends(client, "to another", name_of(other)));
  printf("%s\n", arrives(other));
}
static void disconnected(void) {
  int server = bound(here(0)), other = bound(here(0)), port = free_port();
  int client = bound(here(port));
  struct address name = name_of(client);
  must(connect_to(client, name_of(server)), "connect");
  struct sockaddr none = {.sa_family = AF_UNSPEC};
  printf("no peer any more: %s, ", answer(connect(client, &none, sizeof none)));
  struct address peer = {.length = sizeof peer.six};
  printf("%s, ", answer(getpeername(client, &peer.any, &peer.length)));
  printf("send: %s, the same port: %d, ", answer(send(client, "x", 1, 0)), port_of(name_of(client)) == port);
  sends(other, "from another", name);
  printf("%s\n", arrives(client));
}
static void refusals(void) {
  int client = bound(here(0));
  struct address nobody = here(free_port());
  printf("without a peer: %s, ", sends(client, "x", nobody));
  printf("%s, no error: %d\n", sends(client, "x", nobody), number_of(client, SO_ERROR));
  must(connect_to(client, nobody), "connect");
  printf("to its peer: %s, ", answer(send(client, "x", 1, 0)));
  printf("%s, ", (waits_for(client, POLLIN, PATIENCE_MS) & POLLERR) ? "ERR" : "no error");
  printf("then %s, ", answer(send(client, "x", 1, 0)));
  printf("again %s, ", answer(send(client, "x", 1, 0)));
  waits_for(client, POLLIN, PATIENCE_MS);
  printf("which SO_ERROR tells: %d, ", number_of(client, SO_ERROR) == ECONNREFUSED);
  printf("once: %d\n", number_of(client, SO_ERROR));
  int server = bound(here(0));
  must(connect_to(client, name_of(server)), "connect");
  printf("to another: %s, ", sends(client, "x", nobody));
  rest(AT_REST_MS);
  printf("no error: %d\n", number_of(client, SO_ERROR));
}
static const char *of_size(int client, int server, size_t count) {
  if (send(client, bytes, count, 0) < 0) return errno == EMSGSIZE ? "too long" : error_name(errno);
  comes(server, PATIENCE_MS);
  return recv(server, got, sizeof got, 0) == (ssize_t)count && is_right(got, 0, count) ? "arrives" : "wrong";
}
static void sizes(void) {
  fill(bytes, 0, sizeof bytes);
  int server = bound(here(0)), client = socket_of(AF_INET, SOCK_DGRAM);
  must(connect_to(client, name_of(server)), "connect");
  printf("IPv4: %d %s, ", MOST, of_size(client, server, MOST));
  printf("%d %s\n", MOST + 1, of_size(client, server, MOST + 1));
}
static void sizes_six(void) {
  fill(bytes, 0, sizeof bytes);
  int six = bound(here_six(0)), to_six = socket_of(AF_INET6, SOCK_DGRAM);
  must(connect_to(to_six, name_of(six)), "connect");
  printf("IPv6: %d %s, ", MOST_SIX, of_size(to_six, six, MOST_SIX));
  printf("%d %s\n", MOST_SIX + 1, of_size(to_six, six, MOST_SIX + 1));
}
/* One that doesn't fit is dropped whole, and nobody tells the sender. The others stay in order. */
static void flood(void) {
  int server = bound(here(0)), client = socket_of(AF_INET, SOCK_DGRAM), sent = 0, came = 0, right = 1;
  set_number(server, SO_RCVBUF, SMALL_BUFFER);
  must(connect_to(client, name_of(server)), "connect");
  for (int at = 0; at < FLOOD; at++) {
    memset(bytes, at, PIECE);
    sent += send(client, bytes, PIECE, 0) == PIECE;
  }
  for (int last = -1; comes(server, AT_REST_MS); came++) {
    ssize_t count = recv(server, got, sizeof got, 0);
    right &= count == PIECE && got[0] > last && got[PIECE - 1] == got[0];
    last = got[0];
  }
  printf("sent %d, some came: %d, whole and in order: %d, ", sent, came > 0 && came < FLOOD, right);
  printf("then there is room again: %s, ", answer(send(client, "again", 5, 0)));
  printf("%s\n", arrives(server));
}
static const char *binds(struct address to) {
  int fd = socket_of(to.any.sa_family, SOCK_DGRAM);
  const char *text = answer(bind_to(fd, to));
  close(fd);
  return text;
}
static struct address any_six(int port) {
  struct address to = here_six(port);
  to.six.sin6_addr = in6addr_any;
  return to;
}
static void families(void) {
  int both = socket_of(AF_INET6, SOCK_DGRAM), no = 0;
  must(setsockopt(both, IPPROTO_IPV6, IPV6_V6ONLY, &no, sizeof no), "setsockopt");
  must(bind_to(both, any_six(0)), "bind");
  int port = port_of(name_of(both));
  printf("its port is taken: %s, ", binds(here(port)));
  printf("%s, for TCP it is free: ", binds(here_six(port)));
  printf("%s\n", answer(bind_to(socket_of(AF_INET, SOCK_STREAM), here(port))));
  int four = bound(here(0)), six = bound(here_six(0));
  struct address from = {.length = sizeof from.six};
  char text[INET6_ADDRSTRLEN], some[16] = {0};
  sends(four, "from IPv4", here(port));
  must(recvfrom(both, some, sizeof some, 0, &from.any, &from.length), "recvfrom");
  printf("%s, sent by %s, ", some, inet_ntop(AF_INET6, &from.six.sin6_addr, text, sizeof text));
  printf("an answer: %s ", sends(both, "to IPv4", from));
  printf("%s, ", arrives(four));
  sends(six, "from IPv6", here_six(port));
  from.length = sizeof from.six;
  memset(some, 0, sizeof some);
  must(recvfrom(both, some, sizeof some, 0, &from.any, &from.length), "recvfrom");
  printf("%s, sent by %s\n", some, inet_ntop(AF_INET6, &from.six.sin6_addr, text, sizeof text));
}
static int sharing(int port) {
  int fd = socket_of(AF_INET, SOCK_DGRAM), on = 1;
  must(setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on), "setsockopt");
  if (bind_to(fd, here(port)) == 0) return fd;
  printf("%s, ", error_name(errno));
  close(fd);
  return -1;
}
/* Two that allow it have the same port. Each datagram comes to one of them: to the one that talks to its sender, if there is one. */
static void shared(void) {
  int first = sharing(0), alone = socket_of(AF_INET, SOCK_DGRAM), peer = bound(here(0)), other = bound(here(0));
  struct address to = name_of(first);
  printf("one that doesn't allow it: %s, ", answer(bind_to(alone, to)));
  int second = sharing(port_of(to));
  if (second < 0) return;
  printf("both have the port: %d\n", port_of(name_of(second)) == port_of(to));
  must(connect_to(first, name_of(peer)), "connect");
  sends(peer, "from the peer", to);
  sends(other, "from another", to);
  printf("the first hears %s, ", arrives(first));
  printf("the second %s, ", arrives(second));
  printf("and no more: %d\n", is_quiet(first) && is_quiet(second));
  close(first);
  sends(peer, "the peer again", to);
  printf("alone it hears %s, ", arrives(second));
  printf("its port is taken: %s\n", answer(bind_to(alone, to)));
}
static void one_family(void) {
  int alone = socket_of(AF_INET6, SOCK_DGRAM), four = bound(here(0)), six = bound(here_six(0)), yes = 1;
  must(setsockopt(alone, IPPROTO_IPV6, IPV6_V6ONLY, &yes, sizeof yes), "setsockopt");
  must(bind_to(alone, any_six(0)), "bind");
  sends(four, "x", here(port_of(name_of(alone))));
  sends(six, "from IPv6", here_six(port_of(name_of(alone))));
  printf("one for IPv6 alone hears %s, ", arrives(alone));
  printf("and nothing else: %d\n", is_quiet(alone));
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "rules") == 0) rules();
  if (strcmp(scene, "records") == 0) records();
  if (strcmp(scene, "connections") == 0) connections();
  if (strcmp(scene, "disconnected") == 0) disconnected();
  if (strcmp(scene, "one-family") == 0) one_family();
  if (strcmp(scene, "shared") == 0) shared();
  if (strcmp(scene, "refusals") == 0) refusals();
  if (strcmp(scene, "sizes") == 0) sizes();
  if (strcmp(scene, "sizes-six") == 0) sizes_six();
  if (strcmp(scene, "flood") == 0) flood();
  if (strcmp(scene, "families") == 0) families();
  return 0;
}

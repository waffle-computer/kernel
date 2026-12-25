/* Who has a port, for both families. */
#include "common.h"
#include <signal.h>

static int set_six_only(int fd, int value) { return setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &value, sizeof value); }
static struct address any_six(void) {
  struct address to = here_six(0);
  to.six.sin6_addr = in6addr_any;
  return to;
}
static struct address any_four(void) {
  struct address to = here(0);
  to.four.sin_addr.s_addr = htonl(INADDR_ANY);
  return to;
}
static struct address in_six(const char *text, int port) {
  struct address to = here_six(port);
  if (inet_pton(AF_INET6, text, &to.six.sin6_addr) != 1) give_up(text);
  return to;
}
static const char *binds(struct address to) {
  int fd = socket_of(to.any.sa_family, SOCK_STREAM);
  const char *text = answer(bind_to(fd, to));
  close(fd);
  return text;
}
static const char *connects(struct address to) { return connected(to) < 0 ? error_name(errno) : "connected"; }
static int echoes(int client, int server) {
  int taken = must(accept(server, NULL, NULL), "accept");
  tell(client, 'x');
  int right = hear(taken) == 'x' && port_of(name_of(client)) == port_of(peer_of(taken)) &&
              port_of(peer_of(client)) == port_of(name_of(server));
  close(taken);
  close(client);
  return right;
}

static void both_families(void) {
  int server = socket_of(AF_INET6, SOCK_STREAM);
  must(set_six_only(server, 0), "setsockopt");
  must(bind_to(server, any_six()), "bind");
  int port = port_of(name_of(server));
  printf("it has a port: %d, taken for IPv4 too: %s\n", port > 0, binds(here(port)));
  printf("before it listens: %s\n", connects(here(port)));
  must(listen(server, 4), "listen");
  printf("IPv4 reaches it: %d, ", echoes(must(connected(here(port)), "connect"), server));
  printf("IPv6 reaches it: %d\n", echoes(must(connected(here_six(port)), "connect"), server));
}
static void one_family(void) {
  int server = socket_of(AF_INET6, SOCK_STREAM);
  must(set_six_only(server, 1), "setsockopt");
  must(bind_to(server, any_six()), "bind");
  printf("after a bind it stays so: %s, ", answer(set_six_only(server, 0)));
  printf("an IPv4 socket has none of it: %s\n", answer(set_six_only(socket_of(AF_INET, SOCK_STREAM), 1)));
  must(listen(server, 4), "listen");
  int port = port_of(name_of(server));
  printf("IPv6 reaches it: %d, ", echoes(must(connected(here_six(port)), "connect"), server));
  printf("IPv4 doesn't: %s\n", connects(here(port)));
}
/* A port that was free a moment ago. Nobody else is on this machine. */
static int free_port(void) {
  int fd = socket_of(AF_INET, SOCK_STREAM);
  must(bind_to(fd, here(0)), "bind");
  int port = port_of(name_of(fd));
  close(fd);
  return port;
}
/* A client that chose its port keeps it, also after a refusal. */
static void own_port(void) {
  int server = listening(here(0), 4), nobody = socket_of(AF_INET, SOCK_STREAM);
  must(bind_to(nobody, here(0)), "bind");
  int client = socket_of(AF_INET, SOCK_STREAM);
  int port = free_port();
  must(bind_to(client, here(port)), "bind");
  printf("refused: %s, ", answer(connect_to(client, name_of(nobody))));
  printf("the port stays: %d, taken: %s\n", port_of(name_of(client)) == port, binds(here(port)));
  printf("connect: %s, ", answer(connect_to(client, name_of(server))));
  int taken = must(accept(server, NULL, NULL), "accept");
  printf("the same port: %d, and the listener sees it: %d, ", port_of(name_of(client)) == port, port_of(peer_of(taken)) == port);
  printf("taken: %s\n", binds(here(port)));
  tell(client, 'x');
  printf("it hears: %c, ", hear(taken));
  /* The side that closes first may keep its port for a while. That is the listener's here. */
  close(taken);
  printf("the end: %d, ", hear(client) == 0);
  close(client);
  printf("then the port is free: %s\n", binds(here(port)));
}
/* A socket of IPv6 that names an address of IPv4 on this machine, once for each kind of call. */
static void mapped(const char *text) {
  int server = listening(any_four(), 4), hears = socket_of(AF_INET, SOCK_DGRAM), says = socket_of(AF_INET6, SOCK_DGRAM);
  must(bind_to(hears, any_four()), "bind");
  struct address to = in_six(text, port_of(name_of(server)));
  printf("%s: connect %d, ", text, echoes(must(connected(to), "connect"), server));
  to.six.sin6_port = htons(port_of(name_of(hears)));
  must(sendto(says, "a", 1, 0, &to.any, to.length), "sendto");
  printf("sendto %c, ", hear(hears));
  must(connect_to(says, to), "connect a datagram socket");
  tell(says, 'b');
  printf("send %c, bind %s\n", hear(hears), binds(in_six(text, 0)));
}
/* Where the C library asks for names. Linux keeps all low ports for root. */
static void name_server(int type, const char *kind) {
  enum { NAMES = 53 };
  struct address any = any_four(), six = any_six();
  any.four.sin_port = six.six.sin6_port = htons(NAMES);
  const struct address all[] = {
      here(NAMES), any, here_six(NAMES), six, in_six("::ffff:127.0.0.1", NAMES), in_six("::ffff:0.0.0.0", NAMES),
  };
  printf("%s:", kind);
  for (size_t at = 0; at < sizeof all / sizeof *all; at++) {
    int fd = socket_of(all[at].any.sa_family, type);
    printf(" %s", answer(bind_to(fd, all[at])));
    close(fd);
  }
  printf("\n");
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "both") == 0) both_families();
  if (strcmp(scene, "one") == 0) one_family();
  if (strcmp(scene, "own") == 0) own_port();
  if (strcmp(scene, "mapped") == 0) {
    mapped("::ffff:127.0.0.1");
    mapped("::ffff:127.0.0.2");
    mapped("::ffff:0.0.0.0");
  }
  if (strcmp(scene, "names") == 0) {
    name_server(SOCK_STREAM, "TCP");
    name_server(SOCK_DGRAM, "UDP");
  }
  return 0;
}

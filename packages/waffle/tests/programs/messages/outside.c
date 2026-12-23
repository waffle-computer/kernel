/* Addresses of both families on this computer, and what a program hears when there is no way to another one. */
#include "messages.h"
#include <arpa/inet.h>
#include <signal.h>

static struct address address(const char *text, int port) {
  struct address to = {.six = {.sin6_family = AF_INET6, .sin6_port = htons(port)}, .length = sizeof to.six};
  if (inet_pton(AF_INET6, text, &to.six.sin6_addr) == 1) return to;
  to = (struct address){.four = {.sin_family = AF_INET, .sin_port = htons(port)}, .length = sizeof to.four};
  if (inet_pton(AF_INET, text, &to.four.sin_addr) != 1) give_up(text);
  return to;
}
/* The port is at the same place in both families. */
static int port_of(int fd) { return ntohs(name_of(fd).four.sin_port); }
static const char *host_of(struct address name) {
  static char texts[4][INET6_ADDRSTRLEN];
  static int next;
  const void *bytes = name.any.sa_family == AF_INET ? (const void *)&name.four.sin_addr : &name.six.sin6_addr;
  return inet_ntop(name.any.sa_family, bytes, texts[next++ % 4], INET6_ADDRSTRLEN);
}

static void no_way_out(void) {
  static const struct {
    const char *far;
    const char *near;
  } hosts[] = {{"198.51.100.7", "127.0.0.1"}, {"2001:db8::7", "::1"}, {"::ffff:198.51.100.7", "::ffff:127.0.0.1"}};
  for (int at = 0; at < 3; at++) {
    const char *near = hosts[at].near;
    struct address to = address(hosts[at].far, 7000);
    int udp = socket_of(to.any.sa_family, SOCK_DGRAM);
    printf("%s, UDP: %s", hosts[at].far, answer(send_to(udp, "x", to)));
    printf(", connect: %s", answer(connect_to(udp, to)));
    int tcp = socket_of(to.any.sa_family, SOCK_STREAM);
    printf(", TCP: %s\n", answer(connect_to(tcp, to)));
    int server = bound(SOCK_DGRAM, address(near, 0));
    printf("the same socket reaches %s: %s\n", near, answer(send_to(udp, "x", address(near, port_of(server)))));
  }
}

static void meets(const char *what, int listener, const char *host) {
  int client = connected(SOCK_STREAM, address(host, port_of(listener)));
  struct address from = room_for_name();
  int served = must(accept(listener, &from.any, &from.length), "accept");
  printf("%s, from %s: accept %s", what, host_of(name_of(client)), host_of(from));
  printf(", its own %s", host_of(name_of(served)));
  printf(", the same port: %d\n", ntohs(from.four.sin_port) == port_of(client));
}
/* The system may give both families the same number. While the first one has it, the next one gets another. */
static int listening_apart(const char *host, int from) {
  int fd = listening(address(host, 0));
  return port_of(fd) == port_of(from) ? listening(address(host, 0)) : fd;
}
static void both_families(void) {
  int six = listening(address("::1", 0)), all = listening(address("::", 0)), four = listening_apart("127.0.0.1", six);
  meets("IPv6", six, "::1");
  meets("IPv6 to a socket for all", all, "::1");
  meets("IPv4 to a socket for all", all, "127.0.0.1");
  meets("IPv4 as IPv6", four, "::ffff:127.0.0.1");
  int stranger = socket_of(AF_INET, SOCK_STREAM);
  printf("IPv4 where only ::1 listens: %s\n", answer(connect_to(stranger, address("127.0.0.1", port_of(six)))));
}

/* The same port is another one in each family. The socket for both can't have it then. */
static void same_port(void) {
  static const int types[] = {SOCK_STREAM, SOCK_DGRAM};
  for (int at = 0; at < 2; at++) {
    int four = bound(types[at], address("127.0.0.1", 0));
    int port = port_of(four), six = socket_of(AF_INET6, types[at]), all = socket_of(AF_INET6, types[at]);
    printf("%s: beside 127.0.0.1, ::1: %s", at == 0 ? "TCP" : "UDP", answer(bind_to(six, address("::1", port))));
    printf(", all: %s\n", answer(bind_to(all, address("::", port))));
  }
}
static const char *next_of(int fd) {
  static char texts[4][INET6_ADDRSTRLEN + 8];
  static int next;
  char byte, *text = texts[next++ % 4];
  struct address from = room_for_name();
  must(recvfrom(fd, &byte, 1, 0, &from.any, &from.length), "recvfrom");
  snprintf(text, sizeof *texts, "%c from %s", byte, host_of(from));
  return text;
}
static void datagrams_of_both(void) {
  int all = bound(SOCK_DGRAM, address("::", 0)), six = bound(SOCK_DGRAM, address("::1", 0));
  int port = port_of(all);
  int from_four = bound(SOCK_DGRAM, address("127.0.0.1", 0)), from_six = bound(SOCK_DGRAM, address("::1", 0));
  must(send_to(from_four, "4", address("127.0.0.1", port)), "sendto");
  must(send_to(from_six, "6", address("::1", port)), "sendto");
  printf("a socket for all gets %s", next_of(all));
  printf(", and %s\n", next_of(all));
  must(send_to(all, "x", address("::ffff:127.0.0.1", port_of(from_four))), "sendto");
  printf("its answer by IPv4: %s\n", next_of(from_four));
  must(send_to(from_four, "4", address("127.0.0.1", port_of(six))), "sendto");
  must(send_to(from_six, "6", address("::1", port_of(six))), "sendto");
  printf("a socket for ::1 gets %s\n", next_of(six));
}

/* A client that never calls `bind` gets its port with its first datagram, and waits for an answer there. */
static void never_bound(void) {
  static const char *const hosts[][2] = {{"127.0.0.1", "127.0.0.1"}, {"::1", "::1"}, {"::ffff:127.0.0.1", "127.0.0.1"}};
  for (int at = 0; at < 3; at++) {
    int server = bound(SOCK_DGRAM, address(hosts[at][1], 0));
    struct address to = address(hosts[at][0], port_of(server)), from = room_for_name();
    int client = socket_of(to.any.sa_family, SOCK_DGRAM);
    must(send_to(client, "q", to), "sendto");
    char byte;
    must(recvfrom(server, &byte, 1, 0, &from.any, &from.length), "recvfrom");
    must(sendto(server, "a", 1, 0, &from.any, from.length), "sendto");
    printf("a client of %s, the answer: %s", hosts[at][0], is_woken(client, POLLIN));
    printf(", %s\n", next_of(client));
  }
}
/* Two sockets with the same number, one in each family. Somebody else may have it in one of them, so it takes a few tries. */
enum { TRIES = 20 };
static void with_one_number(int *four, int *six) {
  for (int at = 0; at < TRIES; at++) {
    *four = bound(SOCK_DGRAM, address("127.0.0.1", 0));
    *six = socket_of(AF_INET6, SOCK_DGRAM);
    if (bind_to(*six, address("::1", port_of(*four))) == 0) return;
    if (errno != EADDRINUSE) break;
    close(*four);
    close(*six);
  }
  give_up("one port in both families");
}
static void only_the_peer(void) {
  int four, six;
  with_one_number(&four, &six);
  int all = bound(SOCK_DGRAM, address("::", 0));
  must(connect_to(all, address("::ffff:127.0.0.1", port_of(four))), "connect");
  must(send_to(six, "6", address("::1", port_of(all))), "sendto");
  must(send_to(four, "4", address("127.0.0.1", port_of(all))), "sendto");
  printf("its peer has the same port in the other family: %s", next_of(all));
  char byte;
  printf(", then %s\n", answer(recv(all, &byte, 1, MSG_DONTWAIT)));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"no-way-out", no_way_out},
      {"both-families", both_families},
      {"same-port", same_port},
      {"datagrams", datagrams_of_both},
      {"never-bound", never_bound},
      {"only-the-peer", only_the_peer},
  };
  return count == 2 ? play(scenes, sizeof scenes / sizeof *scenes, args) : 2;
}

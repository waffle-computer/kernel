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
static void both_families(void) {
  int six = listening(address("::1", 0)), all = listening(address("::", 0)), four = listening(address("127.0.0.1", 0));
  meets("IPv6", six, "::1");
  meets("IPv6 to a socket for all", all, "::1");
  meets("IPv4 to a socket for all", all, "127.0.0.1");
  meets("IPv4 as IPv6", four, "::ffff:127.0.0.1");
  int stranger = socket_of(AF_INET, SOCK_STREAM);
  printf("IPv4 where only ::1 listens: %s\n", answer(connect_to(stranger, address("127.0.0.1", port_of(six)))));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {{"no-way-out", no_way_out}, {"both-families", both_families}};
  return count == 2 ? play(scenes, sizeof scenes / sizeof *scenes, args) : 2;
}

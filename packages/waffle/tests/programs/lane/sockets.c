/* Sockets whose other end is another process, so that every call here has to wait at some time. */
#include "other-half.h"
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>

typedef struct sockaddr Any;
static struct sockaddr_in at(int port) {
  struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons(port)};
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return address;
}
static int port_of(int fd) {
  struct sockaddr_in address;
  socklen_t length = sizeof address;
  return getsockname(fd, (Any *)&address, &length) ? -1 : ntohs(address.sin_port);
}
static int bound(int type) {
  int fd = socket(AF_INET, type, 0);
  struct sockaddr_in address = at(0);
  if (bind(fd, (Any *)&address, sizeof address)) say("bind", -1);
  return fd;
}
static int listener(void) {
  int fd = bound(SOCK_STREAM);
  if (listen(fd, 4)) say("listen", -1);
  return fd;
}
static int joined(int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in address = at(port);
  return connect(fd, (Any *)&address, sizeof address) ? -1 : fd;
}
static struct sockaddr_un named(const char *path) {
  struct sockaddr_un address = {.sun_family = AF_UNIX};
  strcpy(address.sun_path, path);
  return address;
}

/* The other halves. */
static int talk(int port) {
  char word[8];
  rest(A_WHILE);
  int fd = joined(port);
  if (fd < 0) return 1;
  rest(A_WHILE);
  if (send(fd, "hello", 5, 0) != 5) return 2;
  if (recv(fd, word, sizeof word, 0) != 5 || memcmp(word, "reply", 5)) return 3;
  fill(large, LARGE);
  for (size_t done = 0; done < LARGE;) {
    ssize_t n = send(fd, large + done, done + 50000 < LARGE ? 50000 : LARGE - done, 0);
    if (n <= 0) return 4;
    done += n;
  }
  shutdown(fd, SHUT_WR);
  rest(A_WHILE);
  size_t got = 0;
  for (ssize_t n; (n = read(fd, copy + got, sizeof copy - got)) > 0;) got += n;
  return got == LARGE && right(copy, LARGE) == LARGE ? 0 : 5;
}
static int datagram(int port) {
  struct sockaddr_in address = at(port);
  int fd = bound(SOCK_DGRAM);
  rest(A_WHILE);
  return sendto(fd, "a datagram", 10, 0, (Any *)&address, sizeof address) != 10;
}
static int by_name(const char *path) {
  struct sockaddr_un address = named(path);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  rest(A_WHILE);
  if (connect(fd, (Any *)&address, sizeof address)) return 1;
  char first[] = "in two ", second[] = "parts";
  struct iovec parts[] = {{first, 7}, {second, 5}};
  struct msghdr message = {.msg_iov = parts, .msg_iovlen = 2};
  return sendmsg(fd, &message, 0) != 12;
}

static void stream(void) {
  char word[8];
  struct sockaddr_in peer;
  socklen_t length = sizeof peer;
  int listening = listener();
  pid_t other = start_with("talk", port_of(listening));
  int fd = accept(listening, (Any *)&peer, &length);
  printf("accept: %s, length %d, family %s, address %x, port %s\n", fd >= 0 ? "yes" : name_of(errno), (int)length,
         peer.sin_family == AF_INET ? "inet" : "other", ntohl(peer.sin_addr.s_addr), peer.sin_port ? "yes" : "none");
  ssize_t got = recv(fd, word, sizeof word, 0);
  say("recv", got);
  printf("%.*s\n", (int)got, word);
  say("send", send(fd, "reply", 5, 0));
  say("recv, all of it", recv(fd, copy, LARGE, MSG_WAITALL));
  say("right", right(copy, LARGE));
  say("recv at the end", recv(fd, word, sizeof word, 0));
  say("send, all of it", send(fd, copy, LARGE, 0));
  close(fd);
  ended(other);
  close(listening);
}
static void addresses(void) {
  int listening = listener(), client = joined(port_of(listening)), server = accept(listening, NULL, NULL);
  unsigned char bytes[sizeof(struct sockaddr_in) + 4];
  memset(bytes, 0xee, sizeof bytes);
  socklen_t length = 4;
  say("getsockname in 4 bytes", getsockname(client, (Any *)bytes, &length));
  printf("length %d, the fifth byte is %x\n", (int)length, bytes[4]);
  struct sockaddr_in peer;
  length = sizeof peer;
  say("getpeername", getpeername(client, (Any *)&peer, &length));
  printf("the listener's port: %d\n", ntohs(peer.sin_port) == port_of(listening));
  int value = 0;
  length = sizeof value;
  say("getsockopt", getsockopt(client, SOL_SOCKET, SO_TYPE, &value, &length));
  printf("type %d, length %d\n", value == SOCK_STREAM, (int)length);
  value = 1;
  say("setsockopt", setsockopt(client, IPPROTO_TCP, TCP_NODELAY, &value, sizeof value));
  int file = open("/dev/null", O_RDONLY);
  say("getsockopt of a file", getsockopt(file, SOL_SOCKET, SO_TYPE, &value, &length));
  close(file);
  say("recv, not now", recv(server, bytes, 4, MSG_DONTWAIT));
  send(client, "peek", 4, 0);
  say("recv, only to see", recv(server, bytes, 4, MSG_PEEK));
  say("and again", recv(server, bytes, sizeof bytes, 0));
  close(client), close(server), close(listening);
}
static void datagrams(void) {
  char word[64];
  struct sockaddr_in from;
  socklen_t length = sizeof from;
  int fd = bound(SOCK_DGRAM);
  pid_t other = start_with("datagram", port_of(fd));
  say("recvfrom", recvfrom(fd, word, sizeof word, 0, (Any *)&from, &length));
  printf("%.10s, from another port: %d\n", word, from.sin_port != 0 && ntohs(from.sin_port) != port_of(fd));
  ended(other);
  struct sockaddr_in here = at(port_of(fd));
  say("sendto itself", sendto(fd, large, 65507, 0, (Any *)&here, sizeof here));
  say("recv in 3 bytes", recv(fd, word, 3, MSG_TRUNC));
  say("sendto, too long", sendto(fd, large, LARGE, 0, (Any *)&here, sizeof here));
  struct timeval limit = {0, 40000};
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit);
  say("recv with a limit", recv(fd, word, sizeof word, 0));
  close(fd);
}
static void unixes(void) {
  const char *path = "socket";
  struct sockaddr_un address = named(path);
  int listening = socket(AF_UNIX, SOCK_STREAM, 0);
  say("bind to a path", bind(listening, (Any *)&address, sizeof address));
  listen(listening, 1);
  pid_t other = start("by_name", path);
  int fd = accept(listening, NULL, NULL);
  char first[5] = "", second[32] = "";
  struct iovec parts[] = {{first, 4}, {second, 31}};
  struct msghdr message = {.msg_iov = parts, .msg_iovlen = 2};
  ended(other);
  say("recvmsg", recvmsg(fd, &message, 0));
  printf("%s, %s\n", first, second);
  close(fd), close(listening), unlink(path);
  int both[2];
  say("socketpair", socketpair(AF_UNIX, SOCK_STREAM, 0, both));
  close(both[1]);
  say("send to nobody", send(both[0], "x", 1, MSG_NOSIGNAL));
  handled = 0;
  handle(SIGPIPE, count, 0);
  say("and with a signal", send(both[0], "x", 1, 0));
  printf("SIGPIPE %d\n", (int)handled);
  close(both[0]);
}

/* Makes calls of its own while another call waits, and lets the other half go on. */
static int own[2], told[2];
static void busy(int signal) {
  char word[4];
  (void)signal;
  if (write(own[1], "abc", 3) == 3 && recv(own[0], word, 4, 0) == 3) handled++;
  if (handled == 1 && write(told[1], "x", 1) != 1) handled = -1;
}
static void interrupted(void) {
  char word[8] = "";
  int listening = listener(), both[2];
  handle(SIGUSR1, count, 0);
  pid_t other = keep_signalling(SIGUSR1);
  say("accept, with a signal", accept(listening, NULL, NULL));
  quiet(other);
  socketpair(AF_UNIX, SOCK_STREAM, 0, own);
  socketpair(AF_UNIX, SOCK_STREAM, 0, both);
  socketpair(AF_UNIX, SOCK_STREAM, 0, told);
  handled = 0;
  handle(SIGUSR1, busy, SA_RESTART);
  snprintf(word, sizeof word, "%d %d", told[0], both[1]);
  pid_t later = start("later", word);
  other = keep_signalling(SIGUSR1);
  say("recv, that goes on", recv(both[0], word, sizeof word, 0));
  quiet(other);
  printf("%.5s, handled: %d\n", word, handled > 0);
  ended(later);
  close(listening), close(both[0]), close(both[1]), close(own[0]), close(own[1]), close(told[0]), close(told[1]);
}
/* It writes only after a handler has run. More of them run while it rests. */
static int later(const char *word) {
  int from, to;
  char one[1];
  if (sscanf(word, "%d %d", &from, &to) != 2 || read(from, one, 1) != 1) return 1;
  rest(4 * A_WHILE);
  return write(to, "later", 5) != 5;
}

int main(int count, char **arguments) {
  self = arguments[0];
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (count == 3) {
    const char *role = arguments[1], *word = arguments[2];
    if (!strcmp(role, "talk")) return talk(atoi(word));
    if (!strcmp(role, "datagram")) return datagram(atoi(word));
    if (!strcmp(role, "by_name")) return by_name(word);
    if (!strcmp(role, "later")) return later(word);
    return send_signal(role, word);
  }
  enter_folder();
  stream();
  addresses();
  datagrams();
  unixes();
  interrupted();
  leave_folder();
  return 0;
}

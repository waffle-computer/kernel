/* Sockets on one computer. Usage: net WHAT [ARGS]. The same program runs on both kernels. */
#include "test.h"
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>

typedef struct sockaddr Any;
static struct sockaddr_in at(int port) {
  struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons(port)};
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return address;
}
static int portOf(int fd) {
  struct sockaddr_in address;
  socklen_t length = sizeof address;
  return getsockname(fd, (Any *)&address, &length) ? -1 : ntohs(address.sin_port);
}
static int listener(int backlog) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in address = at(0);
  if (bind(fd, (Any *)&address, sizeof address) || listen(fd, backlog)) return -1;
  return fd;
}
static int joined(int listening) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in address = at(portOf(listening));
  return connect(fd, (Any *)&address, sizeof address) ? -1 : fd;
}
static struct sockaddr_un named(const char *path) {
  struct sockaddr_un address = {.sun_family = AF_UNIX};
  strcpy(address.sun_path, path);
  return address;
}

static void tcp(void) {
  char buffer[64];
  int listening = listener(5), one = 1;
  IS(setsockopt(listening, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one), 0);
  IS(portOf(listening) > 0, 1);
  int client = joined(listening);
  IS(client >= 0, 1);
  IS(readable(listening, 1000), POLLIN);
  struct sockaddr_in peer;
  socklen_t length = sizeof peer;
  int server = accept(listening, (Any *)&peer, &length);
  IS(server >= 0, 1);
  IS(ntohs(peer.sin_port), portOf(client));
  IS(ntohl(peer.sin_addr.s_addr), INADDR_LOOPBACK);
  IS(portOf(server), portOf(listening));
  IS(setsockopt(client, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one), 0);
  IS(readable(server, 0), 0);
  IS(send(client, "hello", 5, 0), 5);
  IS(recv(server, buffer, 64, MSG_PEEK), 5);
  IS(read(server, buffer, 2), 2);
  IS(recv(server, buffer + 2, 64, 0), 3);
  IS(memcmp(buffer, "hello", 5), 0);
  FAILS(recv(server, buffer, 64, MSG_DONTWAIT), EAGAIN);
  IS(write(server, "back", 4), 4);
  IS(read(client, buffer, 64), 4);
  /* Half of it closes, and the other half goes on. */
  IS(shutdown(client, SHUT_WR), 0);
  IS(read(server, buffer, 64), 0);
  /* Only those who ask hear of it. The others would never sleep again. */
  struct pollfd half = {.fd = server, .events = 0};
  IS(poll(&half, 1, 20), 0);
  half.events = POLLRDHUP;
  IS(poll(&half, 1, 1000), 1);
  IS(half.revents, POLLRDHUP);
  IS(write(server, "late", 4), 4);
  IS(read(client, buffer, 64), 4);
  FAILS(send(client, "x", 1, MSG_NOSIGNAL), EPIPE);
  close(client);
  /* As on Linux: it hangs up only when the server has closed its half too. */
  IS(readable(server, 1000), POLLIN);
  close(server);
  int port = portOf(listening);
  struct sockaddr_in address = at(port);
  int other = socket(AF_INET, SOCK_STREAM, 0);
  FAILS(bind(other, (Any *)&address, sizeof address), EADDRINUSE);
  close(listening);
  FAILS(connect(other, (Any *)&address, sizeof address), ECONNREFUSED);
  close(other);
}
/* More than the rings hold, checked byte by byte, with a program at each end. */
static void large(void) {
  int listening = listener(1);
  enum { BYTES = 3000000 };
  pid_t child = fork();
  if (child == 0) {
    int out = joined(listening);
    char *bytes = malloc(BYTES);
    for (int i = 0; i < BYTES; i++) bytes[i] = i * 31 >> 3;
    _exit(send(out, bytes, BYTES, 0) == BYTES ? 0 : 1);
  }
  int in = accept(listening, 0, 0), wrong = 0, total = 0, n;
  static char buffer[10007];
  while ((n = read(in, buffer, sizeof buffer)) > 0)
    for (int i = 0; i < n; i++, total++) wrong += buffer[i] != (char)(total * 31 >> 3);
  IS(total, BYTES);
  IS(wrong, 0);
  int status = -1;
  waitpid(child, &status, 0);
  IS(status, 0);
  close(in);
  close(listening);
}
static void unixes(void) {
  char buffer[64];
  int pair[2];
  IS(socketpair(AF_UNIX, SOCK_STREAM, 0, pair), 0);
  IS(write(pair[0], "ab", 2), 2);
  IS(recv(pair[1], buffer, 2, MSG_WAITALL), 2);
  struct ucred who;
  socklen_t length = sizeof who;
  IS(getsockopt(pair[0], SOL_SOCKET, SO_PEERCRED, &who, &length), 0);
  IS(who.pid, getpid());
  close(pair[0]);
  IS(read(pair[1], buffer, 2), 0);
  close(pair[1]);

  char path[64];
  snprintf(path, sizeof path, "/tmp/socket-%d", getpid());
  struct sockaddr_un address = named(path);
  int listening = socket(AF_UNIX, SOCK_STREAM, 0), second = socket(AF_UNIX, SOCK_STREAM, 0);
  FAILS(connect(second, (Any *)&address, sizeof address), ENOENT);
  IS(bind(listening, (Any *)&address, sizeof address), 0);
  struct stat found;
  IS(stat(path, &found), 0);
  IS(S_ISSOCK(found.st_mode), 1);
  FAILS(bind(second, (Any *)&address, sizeof address), EADDRINUSE);
  FAILS(connect(second, (Any *)&address, sizeof address), ECONNREFUSED);
  IS(listen(listening, 2), 0);
  pid_t child = fork();
  if (child == 0) {
    rest(20);
    if (connect(second, (Any *)&address, sizeof address)) _exit(1);
    write(second, "from", 4);
    _exit(read(second, buffer, 64) == 2 ? 0 : 2);
  }
  int server = accept(listening, 0, 0), status = -1;
  IS(read(server, buffer, 64), 4);
  IS(write(server, "to", 2), 2);
  waitpid(child, &status, 0);
  IS(status, 0);
  close(server);
  close(listening);
  /* The file is still there, and names nobody. */
  int third = socket(AF_UNIX, SOCK_STREAM, 0);
  FAILS(connect(third, (Any *)&address, sizeof address), ECONNREFUSED);
  IS(unlink(path), 0);
  close(second);
  close(third);
}
static void udp(void) {
  char buffer[64];
  int a = socket(AF_INET, SOCK_DGRAM, 0), b = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in address = at(0), from;
  IS(bind(a, (Any *)&address, sizeof address), 0);
  address = at(portOf(a));
  FAILS(send(b, "x", 1, 0), EDESTADDRREQ);
  IS(sendto(b, "one", 3, 0, (Any *)&address, sizeof address), 3);
  IS(sendto(b, "", 0, 0, (Any *)&address, sizeof address), 0);
  IS(sendto(b, "three", 5, 0, (Any *)&address, sizeof address), 5);
  socklen_t length = sizeof from;
  IS(recvfrom(a, buffer, 64, 0, (Any *)&from, &length), 3);
  IS(ntohs(from.sin_port), portOf(b));
  IS(recvfrom(a, buffer, 64, 0, 0, 0), 0);
  IS(recvfrom(a, buffer, 2, MSG_TRUNC, 0, 0), 5);
  FAILS(recv(a, buffer, 64, MSG_DONTWAIT), EAGAIN);
  IS(connect(a, (Any *)&from, sizeof from), 0);
  IS(send(a, "back", 4, 0), 4);
  IS(readable(b, 1000), POLLIN);
  IS(recv(b, buffer, 64, 0), 4);
  close(b);
  IS(send(a, "x", 1, 0), 1);
  FAILS(send(a, "x", 1, 0), ECONNREFUSED);
  close(a);
}
/* A server for many with one `epoll`, as most servers are written. */
static void server(void) {
  enum { CLIENTS = 6, ROUNDS = 40 };
  int listening = listener(CLIENTS), epoll = epoll_create1(0);
  struct epoll_event event = {.events = EPOLLIN, .data.fd = listening};
  unblocking(listening);
  epoll_ctl(epoll, EPOLL_CTL_ADD, listening, &event);
  for (int i = 0; i < CLIENTS; i++) {
    if (fork()) continue;
    char out[32], in[32];
    int fd = joined(listening);
    for (int round = 0; round < ROUNDS; round++) {
      int n = snprintf(out, sizeof out, "%d of %d;", round, i);
      if (send(fd, out, n, 0) != n || recv(fd, in, n, MSG_WAITALL) != n || memcmp(in, out, n)) _exit(1);
    }
    _exit(0);
  }
  int open = 0, seen = 0;
  while (seen < CLIENTS || open > 0) {
    if (epoll_wait(epoll, &event, 1, 10000) != 1) {
      IS(seen, CLIENTS);
      break;
    }
    if (event.data.fd == listening) {
      int fd = accept4(listening, 0, 0, SOCK_NONBLOCK);
      if (fd < 0) continue;
      event = (struct epoll_event){.events = EPOLLIN | EPOLLRDHUP | EPOLLET, .data.fd = fd};
      epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &event);
      open++;
      seen++;
      continue;
    }
    char buffer[256];
    int fd = event.data.fd, n;
    while ((n = read(fd, buffer, sizeof buffer)) > 0) write(fd, buffer, n);
    if (n == 0) {
      close(fd);
      open--;
    }
  }
  int status;
  while (wait(&status) > 0) IS(status, 0);
  close(listening);
  close(epoll);
}

/* A handler that writes, and one that itself sends, while recvmsg waits. */
static int told = -1, other = -1;
static void tell(int signal) {
  (void)signal;
  if (told < 0) return;
  int fd = told;
  told = -1;
  if (other >= 0) send(other, "seven b", 7, 0);
  write(fd, "a", 1);
}
static void interrupted(int sends) {
  int ready[2], pair[2], more[2], status = -1;
  char byte = 0;
  pipe(ready);
  socketpair(AF_UNIX, SOCK_STREAM, 0, pair);
  socketpair(AF_UNIX, SOCK_STREAM, 0, more);
  pid_t child = fork();
  if (child == 0) {
    told = ready[1];
    other = sends ? more[0] : -1;
    struct sigaction action = {.sa_handler = tell, .sa_flags = SA_RESTART};
    sigaction(SIGUSR1, &action, 0);
    write(ready[1], "r", 1);
    char one[3] = {0}, two[3] = {0};
    struct iovec parts[2] = {{one, 2}, {two, 2}};
    struct msghdr message = {.msg_iov = parts, .msg_iovlen = 2, .msg_flags = 99};
    IS(recvmsg(pair[0], &message, 0), 4);
    IS(!strcmp(one, "WX") && !strcmp(two, "YZ"), 1);
    IS(message.msg_flags, 0);
    _exit(failed);
  }
  IS(read(ready[0], &byte, 1), 1);
  while (!readable(ready[0], 10)) kill(child, SIGUSR1);
  IS(read(ready[0], &byte, 1), 1);
  IS(byte, 'a');
  IS(send(pair[1], "WXYZ", 4, 0), 4);
  IS(waitpid(child, &status, 0), child);
  IS(status, 0);
  for (int i = 0; i < 2; i++) close(ready[i]), close(pair[i]), close(more[i]);
}

/* A program waits in accept or recv, where the C library itself puts signals off. */
enum { FOUND = 10, CUT = 11, FAILED = 12 };
static void nothing(int signal) { (void)signal; }
static void waiter(int listening, int fd) {
  char byte;
  struct sockaddr_in peer;
  socklen_t length = sizeof peer;
  int found = listening >= 0 ? accept(listening, (Any *)&peer, &length) : recvfrom(fd, &byte, 1, 0, 0, 0);
  if (found >= 0) _exit(FOUND);
  _exit(errno == EINTR ? CUT : FAILED);
}
static pid_t waiting(int listening, int fd, void (*handler)(int)) {
  struct sigaction action = {.sa_handler = handler};
  pid_t child = fork();
  if (child == 0) {
    sigaction(SIGTERM, &action, 0);
    waiter(listening, fd);
  }
  rest(20);
  return child;
}
static void cut(int accepts) {
  int pair[2], status = -1, listening = accepts ? listener(5) : -1;
  socketpair(AF_UNIX, SOCK_STREAM, 0, pair);
  pid_t child = waiting(listening, pair[0], SIG_DFL);
  kill(child, SIGTERM);
  IS(waitpid(child, &status, 0), child);
  IS(WIFSIGNALED(status) ? WTERMSIG(status) : -1, SIGTERM);
  child = waiting(listening, pair[0], nothing);
  kill(child, SIGTERM);
  IS(waitpid(child, &status, 0), child);
  IS(WEXITSTATUS(status), CUT);
  // One that was only stopped waits on.
  child = waiting(listening, pair[0], SIG_DFL);
  kill(child, SIGSTOP);
  IS(waitpid(child, &status, WUNTRACED), child);
  IS(WIFSTOPPED(status), 1);
  kill(child, SIGCONT);
  rest(5);
  IS(waitpid(child, &status, WNOHANG), 0);
  if (accepts) close(joined(listening));
  else send(pair[1], "x", 1, 0);
  IS(waitpid(child, &status, 0), child);
  IS(WEXITSTATUS(status), FOUND);
  close(listening);
  close(pair[0]);
  close(pair[1]);
}

/* Waits that end by themselves, because the socket has a time limit. */
static int limit(int fd, int which, int ms) {
  struct timeval time = {.tv_sec = ms / 1000, .tv_usec = (ms % 1000) * 1000};
  return setsockopt(fd, SOL_SOCKET, which, &time, sizeof time);
}
#define TAKES(what, ms) do { \
  double began_ = now(); \
  FAILS(what, EAGAIN); \
  int took_ = (int)(now() - began_); \
  if (took_ < (ms) - 1 || took_ > (ms) + 500) { failed++; printf("BAD %s:%d %s took %d ms, not %d\n", __func__, __LINE__, #what, took_, (ms)); } \
} while (0)
/* A handler that itself waits on a socket with a limit. */
static int inside = -1, insideTook;
static void waits(int signal) {
  char byte;
  double began = now();
  (void)signal;
  read(inside, &byte, 1);
  insideTook = (int)(now() - began);
}
/* A handler ends such a wait, even one that lets others go on. */
static void handled(int fd, int reads) {
  char byte;
  struct sigaction action = {.sa_handler = waits, .sa_flags = SA_RESTART};
  sigaction(SIGUSR1, &action, 0);
  insideTook = 0;
  pid_t parent = getpid(), child = fork();
  if (child == 0) {
    rest(30);
    kill(parent, SIGUSR1);
    _exit(0);
  }
  FAILS(reads ? read(fd, &byte, 1) : recv(fd, &byte, 1, 0), EINTR);
  IS(insideTook >= 39 && insideTook < 1000, 1);
  waitpid(child, 0, 0);
}
static void limits(void) {
  char few[8];
  int pair[2], listening = listener(5);
  struct timeval found;
  socklen_t length = sizeof found;
  socketpair(AF_UNIX, SOCK_STREAM, 0, pair);
  IS(limit(pair[0], SO_RCVTIMEO, 1040), 0);
  IS(getsockopt(pair[0], SOL_SOCKET, SO_RCVTIMEO, &found, &length), 0);
  IS(length, sizeof found);
  IS(found.tv_sec * 1000 + found.tv_usec / 1000, 1040);
  IS(limit(pair[0], SO_RCVTIMEO, 40), 0);
  TAKES(recv(pair[0], few, 8, 0), 40);
  TAKES(read(pair[0], few, 8), 40);
  TAKES(read(pair[0], few, 8), 40);
  // What came before the end is not lost.
  IS(send(pair[1], "abc", 3, 0), 3);
  IS(recv(pair[0], few, 8, MSG_WAITALL), 3);
  int apart[2];
  socketpair(AF_UNIX, SOCK_STREAM, 0, apart);
  inside = apart[0];
  limit(inside, SO_RCVTIMEO, 40);
  limit(pair[0], SO_RCVTIMEO, 5000);
  handled(pair[0], 0);
  handled(pair[0], 1);
  close(apart[0]);
  close(apart[1]);
  // As much as there is room for, and then nothing. No fork comes after this, so none has to copy it.
  enum { MUCH = 8 << 20 };
  char *much = malloc(MUCH);
  limit(pair[1], SO_SNDTIMEO, 40);
  ssize_t sent = send(pair[1], much, MUCH, 0);
  IS(sent > 0 && sent < MUCH, 1);
  TAKES(send(pair[1], much, 100000, 0), 40);
  TAKES(write(pair[1], much, 100000), 40);
  limit(listening, SO_RCVTIMEO, 40);
  TAKES(accept(listening, 0, 0), 40);
  // A connection has the limits of the socket that it came to.
  int client = joined(listening), server = accept(listening, 0, 0);
  TAKES(recv(server, few, 8, 0), 40);
  struct timeval wrong = {.tv_usec = 1000000};
  IS(setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &wrong, sizeof wrong) == 0, 0);
  int fds[] = {pair[0], pair[1], listening, client, server};
  free(much);
  for (int i = 0; i < 5; i++) close(fds[i]);
}

/* Two ends of the same kind that two programs use. */
static int ends(const char *kind, int near[2], int far[2]) {
  if (!strcmp(kind, "pipe")) {
    int go[2], back[2];
    if (pipe(go) || pipe(back)) return -1;
    near[0] = back[0];
    near[1] = go[1];
    far[0] = go[0];
    far[1] = back[1];
    return 0;
  }
  int pair[2];
  if (!strcmp(kind, "unix") && socketpair(AF_UNIX, SOCK_STREAM, 0, pair)) return -1;
  if (!strcmp(kind, "tcp")) {
    int listening = listener(1);
    pair[0] = joined(listening);
    pair[1] = accept(listening, 0, 0);
    close(listening);
  }
  if (!strcmp(kind, "udp")) {
    for (int i = 0; i < 2; i++) {
      pair[i] = socket(AF_INET, SOCK_DGRAM, 0);
      struct sockaddr_in address = at(0);
      if (bind(pair[i], (Any *)&address, sizeof address)) return -1;
    }
    for (int i = 0; i < 2; i++) {
      struct sockaddr_in address = at(portOf(pair[!i]));
      if (connect(pair[i], (Any *)&address, sizeof address)) return -1;
    }
  }
  near[0] = near[1] = pair[0];
  far[0] = far[1] = pair[1];
  return pair[0] < 0 || pair[1] < 0 ? -1 : 0;
}
static int part(int fd, char *buffer, int size) {
  int got = 0, n;
  while (got < size && (n = read(fd, buffer + got, size - got)) > 0) got += n;
  return got;
}
static int trips(const char *kind, int rounds, int size) {
  int near[2], far[2];
  char *buffer = calloc(1, size);
  if (ends(kind, near, far)) return perror(kind), 1;
  if (fork() == 0) {
    for (int i = 0; i < rounds + rounds / 10; i++) {
      part(far[0], buffer, size);
      write(far[1], buffer, size);
    }
    _exit(0);
  }
  double start = 0;
  for (int i = -(rounds / 10); i < rounds; i++) {
    if (i == 0) start = now();
    write(near[1], buffer, size);
    part(near[0], buffer, size);
  }
  double ms = now() - start;
  wait(0);
  printf("%s round trip of %d bytes: %.2f us\n", kind, size, ms / rounds * 1000);
  return 0;
}
static int stream(const char *kind, int megabytes, int size) {
  int near[2], far[2];
  char *buffer = calloc(1, size);
  if (ends(kind, near, far)) return perror(kind), 1;
  long total = megabytes * 1000000L / size * size;
  if (fork() == 0) {
    close(near[1]);
    if (near[0] != near[1]) close(near[0]);
    for (long got = 0; got < total;) got += read(far[0], buffer, size);
    write(far[1], "x", 1);
    _exit(0);
  }
  double start = now();
  for (long sent = 0; sent < total;) {
    ssize_t n = write(near[1], buffer, size);
    if (n < 0) return perror("write"), 1;
    sent += n;
  }
  read(near[0], buffer, 1);
  double ms = now() - start;
  wait(0);
  printf("%s stream in pieces of %d: %.0f MB/s\n", kind, size, total / ms / 1000);
  return 0;
}
/* A connection, a byte each way, and the end, as HTTP without keep-alive does. */
static int connections(int rounds) {
  int listening = listener(8);
  char byte = 0;
  if (fork() == 0) {
    for (int i = 0; i < rounds; i++) {
      int fd = accept(listening, 0, 0);
      read(fd, &byte, 1);
      write(fd, &byte, 1);
      close(fd);
    }
    _exit(0);
  }
  double start = now();
  for (int i = 0; i < rounds; i++) {
    int fd = joined(listening);
    if (fd < 0) return perror("connect"), 1;
    write(fd, &byte, 1);
    read(fd, &byte, 1);
    close(fd);
  }
  printf("tcp connection: %.2f us\n", (now() - start) / rounds * 1000);
  wait(0);
  return 0;
}

int main(int count, char **args) {
  setvbuf(stdout, 0, _IOLBF, 0);
  const char *what = count > 1 ? args[1] : "test";
  if (!strcmp(what, "trips")) return trips(args[2], atoi(args[3]), atoi(args[4]));
  if (!strcmp(what, "stream")) return stream(args[2], atoi(args[3]), atoi(args[4]));
  if (!strcmp(what, "connections")) return connections(atoi(args[2]));
  if (!strcmp(what, "accept")) {
    int listening = listener(5);
    puts("waiting");
    return accept(listening, 0, 0) < 0;
  }
  tcp();
  large();
  unixes();
  udp();
  server();
  interrupted(0);
  interrupted(1);
  cut(0);
  cut(1);
  limits();
  return finish("net");
}

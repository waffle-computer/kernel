/* Connections to another computer. On Linux: cc outside.c && ./a.out roles 7000 & ./a.out check 127.0.0.1 7000 */
#include "test.h"
#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <sys/time.h>

/* What the other computer does at each port, counted from the first one. */
enum { ECHO, CLOSED, FLOOD, RESET, SLOW, SILENT };
enum { FLOOD_BYTES = 1000000, ECHO_BYTES = 300000, CHUNK = 5000 };
static struct sockaddr_in far;
static char bytes[70000];
static char letter(long at) { return (char)(at * 7 + (at >> 8)); }

static void aim(const char *host, int port) {
  far = (struct sockaddr_in){.sin_family = AF_INET, .sin_port = htons(port)};
  if (inet_pton(AF_INET, host, &far.sin_addr) != 1) failed++;
}
static int reach(int fd, int role) {
  struct sockaddr_in to = far;
  to.sin_port = htons(ntohs(far.sin_port) + role);
  return connect(fd, (struct sockaddr *)&to, sizeof to);
}
static int error_of(int fd) {
  int error = -1;
  socklen_t length = sizeof error;
  getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &length);
  return error;
}
static int new_socket(int flags) { return socket(AF_INET, SOCK_STREAM | flags, 0); }
/* Reads to the end. Answers how many bytes came, or -1 when one is wrong. */
static long read_all(int fd) {
  long at = 0;
  for (long n; (n = read(fd, bytes, sizeof bytes)) > 0; at += n)
    for (long i = 0; i < n; i++) if (bytes[i] != letter(at + i)) return -1;
  return at;
}
static void write_all(int fd, long length) {
  for (long at = 0, n; at < length; at += n) {
    long part = length - at < CHUNK ? length - at : CHUNK;
    for (long i = 0; i < part; i++) bytes[i] = letter(at + i);
    n = write(fd, bytes, part);
    if (n <= 0) return;
  }
}

static void echo(void) {
  int fd = new_socket(0);
  IS(reach(fd, ECHO), 0);
  FAILS(reach(fd, ECHO), EISCONN);
  struct sockaddr_in peer;
  socklen_t length = sizeof peer;
  IS(getpeername(fd, (struct sockaddr *)&peer, &length), 0);
  IS(memcmp(&peer.sin_addr, &far.sin_addr, sizeof peer.sin_addr), 0);
  IS(ntohs(peer.sin_port), ntohs(far.sin_port) + ECHO);
  fflush(stdout);
  /* A child has the same way out, and the same socket. */
  pid_t pid = fork();
  if (pid == 0) {
    write_all(fd, ECHO_BYTES);
    IS(shutdown(fd, SHUT_WR), 0);
    int own = new_socket(0);
    IS(reach(own, ECHO), 0);
    IS(write(own, "x", 1), 1);
    IS(read(own, bytes, 10), 1);
    fflush(stdout);
    _exit(failed);
  }
  IS(read_all(fd), ECHO_BYTES);
  int status;
  IS(waitpid(pid, &status, 0), pid);
  IS(status, 0);
  close(fd);
}
static void refused(void) {
  int fd = new_socket(0);
  FAILS(reach(fd, CLOSED), ECONNREFUSED);
  FAILS(reach(fd, CLOSED), ECONNREFUSED);
  close(fd);
  fd = new_socket(SOCK_NONBLOCK);
  FAILS(reach(fd, CLOSED), EINPROGRESS);
  struct pollfd one = {.fd = fd, .events = POLLIN | POLLOUT};
  IS(poll(&one, 1, 5000), 1);
  IS(one.revents, POLLIN | POLLOUT | POLLERR | POLLHUP);
  IS(error_of(fd), ECONNREFUSED);
  IS(error_of(fd), 0);
  FAILS(reach(fd, CLOSED), ECONNABORTED);
  /* The same socket may try again. */
  FAILS(reach(fd, ECHO), EINPROGRESS);
  IS(poll(&one, 1, 5000), 1);
  IS(one.revents, POLLOUT);
  IS(error_of(fd), 0);
  close(fd);
}
/* What a program does that waits for many things at once. */
static void at_once(void) {
  int fd = new_socket(SOCK_NONBLOCK), epoll = epoll_create1(0);
  struct epoll_event want = {.events = EPOLLIN | EPOLLOUT | EPOLLET, .data.fd = fd}, told;
  IS(epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &want), 0);
  IS(epoll_wait(epoll, &told, 1, 0), 1);
  FAILS(reach(fd, ECHO), EINPROGRESS);
  IS(epoll_wait(epoll, &told, 1, 5000), 1);
  IS(told.events, EPOLLOUT);
  IS(reach(fd, ECHO), 0);
  FAILS(reach(fd, ECHO), EISCONN);
  FAILS(read(fd, bytes, 1), EAGAIN);
  IS(write(fd, "hello", 5), 5);
  do IS(epoll_wait(epoll, &told, 1, 5000), 1);
  while (!(told.events & EPOLLIN) && !failed);
  IS(read(fd, bytes, 10), 5);
  close(fd);
  close(epoll);
}
static void flood(void) {
  int fd = new_socket(0);
  IS(reach(fd, FLOOD), 0);
  IS(read_all(fd), FLOOD_BYTES);
  close(fd);
}
static void reset(void) {
  int fd = new_socket(0);
  IS(reach(fd, RESET), 0);
  IS(read(fd, bytes, 100), 10);
  FAILS(read(fd, bytes, 100), ECONNRESET);
  IS(read(fd, bytes, 100), 0);
  close(fd);
}

/* These need another computer that takes its time. */
static void on_alarm(int signal) { (void)signal; }
static void slow(void) {
  int fd = new_socket(SOCK_NONBLOCK);
  FAILS(reach(fd, SLOW), EINPROGRESS);
  FAILS(reach(fd, SLOW), EALREADY);
  struct pollfd one = {.fd = fd, .events = POLLIN | POLLOUT};
  IS(poll(&one, 1, 0), 0);
  FAILS(write(fd, "x", 1), EAGAIN);
  FAILS(read(fd, bytes, 1), EAGAIN);
  struct sockaddr_in peer;
  socklen_t length = sizeof peer;
  FAILS(getpeername(fd, (struct sockaddr *)&peer, &length), ENOTCONN);
  IS(poll(&one, 1, 5000), 1);
  IS(one.revents, POLLOUT);
  IS(reach(fd, SLOW), 0);
  close(fd);
  /* A handler ends the wait, and the connection goes on. */
  fd = new_socket(0);
  struct sigaction action = {.sa_handler = on_alarm};
  sigaction(SIGALRM, &action, 0);
  struct itimerval soon = {.it_value.tv_usec = 20000};
  setitimer(ITIMER_REAL, &soon, 0);
  FAILS(reach(fd, SLOW), EINTR);
  IS(reach(fd, SLOW), 0);
  close(fd);
  /* So does a time limit. */
  fd = new_socket(0);
  struct timeval limit = {.tv_usec = 50000};
  IS(setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof limit), 0);
  FAILS(reach(fd, SILENT), EINPROGRESS);
  close(fd);
}

/* The other computer, for Linux. */
static void serve(int role) {
  int one = 1, at = new_socket(0);
  setsockopt(at, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  struct sockaddr_in here = far;
  here.sin_port = htons(ntohs(far.sin_port) + role);
  if (bind(at, (struct sockaddr *)&here, sizeof here) || listen(at, 16)) _exit(1);
  for (int fd; (fd = accept(at, 0, 0)) >= 0; close(fd)) {
    if (fork()) continue;
    if (role == FLOOD) write_all(fd, FLOOD_BYTES);
    if (role == ECHO) for (long n; (n = read(fd, bytes, sizeof bytes)) > 0;) write(fd, bytes, n);
    if (role == RESET) {
      struct linger now = {.l_onoff = 1};
      write(fd, bytes, 10);
      usleep(50000);
      setsockopt(fd, SOL_SOCKET, SO_LINGER, &now, sizeof now);
    }
    close(fd);
    _exit(0);
  }
}

/* How long a large answer takes, and `count` times one byte there and back. */
static void get(void) {
  int fd = new_socket(0);
  double from = now();
  IS(reach(fd, 0), 0);
  double open = now() - from;
  const char *ask = "GET / HTTP/1.1\r\nHost: far\r\nConnection: close\r\n\r\n";
  write(fd, ask, strlen(ask));
  long sum = 0, head = 0;
  for (long n; (n = read(fd, bytes, sizeof bytes - 1)) > 0; sum += n) {
    if (head) continue;
    bytes[n] = 0;
    char *body = strstr(bytes, "\r\n\r\n");
    if (body) head = sum + (body + 4 - bytes);
  }
  printf("%ld bytes in %.1f ms, open in %.2f ms\n", sum - head, now() - from, open);
}
static void trips(int count) {
  int fd = new_socket(0);
  IS(reach(fd, ECHO), 0);
  double from = now();
  for (int i = 0; i < count; i++) if (write(fd, "x", 1) != 1 || read(fd, bytes, 1) != 1) failed++;
  printf("%d trips, %.1f us each\n", count, (now() - from) * 1000 / count);
}

/* A server in here, for requests from outside. */
static int request(int fd, char *head, int most, char **body) {
  int length = 0;
  for (long n; length < most && (n = read(fd, head + length, most - length)) > 0;) {
    length += n;
    head[length] = 0;
    if (!(*body = strstr(head, "\r\n\r\n"))) continue;
    *body += 4;
    char *field = strstr(head, "content-length: ");
    if (!field) field = strstr(head, "Content-Length: ");
    if (length - (*body - head) >= (field ? atoi(field + 16) : 0)) break;
  }
  return length;
}
static void answer(int fd) {
  static char head[70001];
  char line[80], *body = head;
  int length = request(fd, head, sizeof head - 1, &body);
  if (!strncmp(head, "GET /hello ", 11)) write(fd, line, sprintf(line, "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nhello\n"));
  if (!strncmp(head, "POST /echo ", 11)) {
    write(fd, line, sprintf(line, "HTTP/1.1 201 Made\r\nContent-Length: %d\r\n\r\n", (int)(length - (body - head))));
    write(fd, body, length - (body - head));
  }
  if (strncmp(head, "GET /long ", 10)) return;
  write(fd, line, sprintf(line, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"));
  for (long at = 0; at < ECHO_BYTES; at += CHUNK) {
    write(fd, line, sprintf(line, "%x\r\n", CHUNK));
    for (long i = 0; i < CHUNK; i++) bytes[i] = letter(at + i);
    write(fd, bytes, CHUNK);
    write(fd, "\r\n", 2);
  }
  write(fd, "0\r\n\r\n", 5);
}

int main(int count, char **words) {
  const char *what = count > 1 ? words[1] : "";
  signal(SIGPIPE, SIG_IGN);
  if (!strcmp(what, "serve")) {
    int at = new_socket(0);
    struct sockaddr_in here = {.sin_family = AF_INET, .sin_port = htons(atoi(words[2]))};
    IS(bind(at, (struct sockaddr *)&here, sizeof here), 0);
    IS(listen(at, 16), 0);
    for (int left = atoi(words[3]); left > 0; left--) {
      int fd = accept(at, 0, 0);
      answer(fd);
      close(fd);
    }
    printf("served\n");
    return failed;
  }
  if (!strcmp(what, "roles")) {
    signal(SIGCHLD, SIG_IGN);
    aim("127.0.0.1", atoi(words[2]));
    for (int role = ECHO; role <= RESET; role++) if (role != CLOSED && !fork()) serve(role);
    return pause();
  }
  if (count < 4) return 2;
  aim(words[2], atoi(words[3]));
  if (!strcmp(what, "none")) {
    int fd = new_socket(0);
    FAILS(reach(fd, ECHO), ENETUNREACH);
  }
  /* Says what a connection gave before it broke. */
  if (!strcmp(what, "until")) {
    int fd = new_socket(0);
    IS(reach(fd, SILENT), 0);
    printf("open\n");
    fflush(stdout);
    long n = read(fd, bytes, sizeof bytes);
    printf("%ld %s\n", n, n < 0 ? strerror(errno) : "");
  }
  if (!strcmp(what, "get")) get();
  if (!strcmp(what, "trips")) trips(atoi(words[4]));
  if (!strcmp(what, "check") || !strcmp(what, "all")) echo(), refused(), at_once(), flood(), reset();
  if (!strcmp(what, "all")) slow();
  if (!failed) printf("outside: right\n");
  return failed != 0;
}

/* What the programs of this folder have in common. Each names <signal.h> itself: the build looks for it in the `.c`. */
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

/* `AT_REST_MS`: a wait has begun by then, as a rule. No case may be wrong when it hasn't. */
enum { PATIENCE_MS = 20000, AT_REST_MS = 50, MS_US = 1000, MS_NS = 1000000, KIB = 1024 };

/* Whole lines go out at once, so a fork copies none. */
static inline void begin(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  signal(SIGPIPE, SIG_IGN);
}
static inline void rest(int ms) {
  struct timespec time = {ms / 1000, ms % 1000 * MS_NS};
  while (nanosleep(&time, &time) != 0 && errno == EINTR) continue;
}

/* The C libraries word their messages differently. */
static inline const char *error_name(int error) {
  static const struct {
    int error;
    const char *name;
  } known[] = {
      {EACCES, "EACCES"},           {EADDRINUSE, "EADDRINUSE"},     {EADDRNOTAVAIL, "EADDRNOTAVAIL"},
      {EAGAIN, "EAGAIN"},           {EBADF, "EBADF"},               {ECONNABORTED, "ECONNABORTED"},
      {ECONNREFUSED, "ECONNREFUSED"}, {ECONNRESET, "ECONNRESET"},   {EDESTADDRREQ, "EDESTADDRREQ"},
      {EEXIST, "EEXIST"},           {EFAULT, "EFAULT"},             {EINPROGRESS, "EINPROGRESS"},
      {EINTR, "EINTR"},             {EINVAL, "EINVAL"},             {EISCONN, "EISCONN"},
      {ELOOP, "ELOOP"},             {EMFILE, "EMFILE"},             {ENOENT, "ENOENT"},
      {ENOPROTOOPT, "ENOPROTOOPT"}, {ENOTCONN, "ENOTCONN"},         {ENOTDIR, "ENOTDIR"},
      {ENOTSOCK, "ENOTSOCK"},       {ENXIO, "ENXIO"},               {EOPNOTSUPP, "EOPNOTSUPP"},
      {EPERM, "EPERM"},             {EPIPE, "EPIPE"},               {ESPIPE, "ESPIPE"},
      {EDOM, "EDOM"},               {EALREADY, "EALREADY"},
  };
  for (size_t at = 0; at < sizeof known / sizeof *known; at++)
    if (known[at].error == error) return known[at].name;
  return strerror(error);
}
/* What a call answered: a number, or the name of its error. Up to four of them fit into one `printf`. */
static inline const char *answer(long long result) {
  static char texts[4][24];
  static int next;
  if (result < 0) return error_name(errno);
  char *text = texts[next++ % 4];
  snprintf(text, sizeof *texts, "%lld", result);
  return text;
}
static inline void give_up(const char *what) {
  printf("%s: %s\n", what, error_name(errno));
  fflush(stdout);
  _exit(98);
}
static inline int must(int result, const char *what) {
  if (result < 0) give_up(what);
  return result;
}

/* Only a child that `fork` gave and that nobody has collected yet may be signalled: -1 would be everybody. */
static inline void send_to(pid_t child, int signal) {
  if (child <= 1) give_up("a signal for no process");
  must(kill(child, signal), "kill");
}
static inline const char *end_of(pid_t child) {
  static char text[32];
  int status = 0;
  while (waitpid(child, &status, 0) < 0)
    if (errno != EINTR) return error_name(errno);
  if (WIFSIGNALED(status)) snprintf(text, sizeof text, "ended by %d", WTERMSIG(status));
  else snprintf(text, sizeof text, "exited with %d", WEXITSTATUS(status));
  return text;
}

struct address {
  union {
    struct sockaddr any;
    struct sockaddr_un local;
    struct sockaddr_in four;
    struct sockaddr_in6 six;
  };
  socklen_t length;
};
static inline struct address at_path(const char *path) {
  struct address to = {.local = {.sun_family = AF_UNIX}};
  size_t length = strlen(path);
  if (length >= sizeof to.local.sun_path) give_up("a path that doesn't fit");
  memcpy(to.local.sun_path, path, length + 1);
  to.length = offsetof(struct sockaddr_un, sun_path) + length + 1;
  return to;
}
/* A name that is in no folder. It may have any bytes in it. */
static inline struct address nowhere(const char *name, size_t length) {
  struct address to = {.local = {.sun_family = AF_UNIX}};
  memcpy(to.local.sun_path + 1, name, length);
  to.length = offsetof(struct sockaddr_un, sun_path) + 1 + length;
  return to;
}
static inline struct address here(int port) {
  struct address to = {.four = {.sin_family = AF_INET, .sin_port = htons(port)}, .length = sizeof to.four};
  to.four.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return to;
}
static inline struct address here_six(int port) {
  struct address to = {.six = {.sin6_family = AF_INET6, .sin6_port = htons(port)}, .length = sizeof to.six};
  to.six.sin6_addr = in6addr_loopback;
  return to;
}
static inline int bind_to(int fd, struct address to) { return bind(fd, &to.any, to.length); }
static inline int connect_to(int fd, struct address to) { return connect(fd, &to.any, to.length); }
static inline struct address name_of(int fd) {
  struct address name = {.length = sizeof name.six > sizeof name.local ? sizeof name.six : sizeof name.local};
  must(getsockname(fd, &name.any, &name.length), "getsockname");
  return name;
}
static inline struct address peer_of(int fd) {
  struct address name = {.length = sizeof name.six > sizeof name.local ? sizeof name.six : sizeof name.local};
  must(getpeername(fd, &name.any, &name.length), "getpeername");
  return name;
}
/* The port is at the same place in both families. */
static inline int port_of(struct address name) { return ntohs(name.four.sin_port); }

static inline int socket_of(int family, int type) { return must(socket(family, type, 0), "socket"); }
static inline int listening(struct address to, int backlog) {
  int fd = socket_of(to.any.sa_family, SOCK_STREAM);
  must(bind_to(fd, to), "bind");
  must(listen(fd, backlog), "listen");
  return fd;
}
/* A new connection, or -1 with the reason. */
static inline int connected(struct address to) {
  int fd = socket_of(to.any.sa_family, SOCK_STREAM);
  if (connect_to(fd, to) == 0) return fd;
  int error = errno;
  close(fd);
  errno = error;
  return -1;
}
/* The kinds of connection that most cases run on. */
static inline int is_tcp(const char *kind) { return strcmp(kind, "tcp") == 0; }
static inline void connection(const char *kind, int ends[2]) {
  if (!is_tcp(kind)) {
    must(socketpair(AF_UNIX, SOCK_STREAM, 0, ends), "socketpair");
    return;
  }
  int server = listening(here(0), 1);
  ends[0] = must(connected(name_of(server)), "connect");
  ends[1] = must(accept(server, NULL, NULL), "accept");
  close(server);
}

static inline int waits_for(int fd, int events, int ms) {
  struct pollfd wait = {fd, events, 0};
  int count;
  while ((count = poll(&wait, 1, ms)) < 0 && errno == EINTR) continue;
  return count > 0 ? wait.revents : 0;
}
/* All that `poll` has to say of it now. */
static inline const char *state_of(int fd) {
  static char text[32];
  int events = waits_for(fd, POLLIN | POLLOUT, 0);
  snprintf(text, sizeof text, "%s%s%s%s", events & POLLIN ? " IN" : "", events & POLLOUT ? " OUT" : "",
           events & POLLERR ? " ERR" : "", events & POLLHUP ? " HUP" : "");
  return text[0] ? text + 1 : "nothing";
}
static inline void tell(int fd, char what) { must(write(fd, &what, 1), "a line between processes"); }
/* The next byte, or 0 at the end. */
static inline char hear(int fd) {
  char what = 0;
  ssize_t count;
  while ((count = read(fd, &what, 1)) < 0 && errno == EINTR) continue;
  return count == 1 ? what : 0;
}
static inline int comes(int fd, int ms) { return waits_for(fd, POLLIN, ms) != 0; }

/* The byte at each place of a stream, so that a lost, doubled or moved one shows. */
static inline unsigned char byte_at(size_t place) { return (place * 31) ^ (place >> 8) ^ (place >> 16); }
static inline void fill(unsigned char *bytes, size_t from, size_t count) {
  for (size_t at = 0; at < count; at++) bytes[at] = byte_at(from + at);
}
static inline int is_right(const unsigned char *bytes, size_t from, size_t count) {
  for (size_t at = 0; at < count; at++)
    if (bytes[at] != byte_at(from + at)) return 0;
  return 1;
}
static inline void send_all(int fd, const void *bytes, size_t count) {
  for (size_t sent = 0; sent < count;) {
    ssize_t some = send(fd, (const char *)bytes + sent, count - sent, 0);
    if (some < 0 && errno == EINTR) continue;
    sent += must(some, "send");
  }
}
/* Sends until nothing more fits, and answers how many bytes that were. */
static inline size_t fill_up(int fd, size_t from) {
  static unsigned char some[4 * KIB];
  size_t sent = 0;
  for (;;) {
    fill(some, from + sent, sizeof some);
    ssize_t count = send(fd, some, sizeof some, MSG_DONTWAIT);
    if (count < 0 && errno == EAGAIN) return sent;
    sent += must(count, "send");
  }
}
/* Reads to the end or an error, and answers how many right bytes there were. `errno` is 0 at an end. */
static inline size_t drain(int fd, size_t from) {
  static unsigned char some[64 * KIB];
  size_t got = 0;
  for (;;) {
    ssize_t count = recv(fd, some, sizeof some, 0);
    if (count <= 0) {
      if (count == 0) errno = 0;
      return got;
    }
    if (!is_right(some, from + got, count)) {
      printf("wrong bytes after %zu\n", from + got);
      _exit(97);
    }
    got += count;
  }
}
static inline void set_time(int fd, int option, int ms) {
  struct timeval time = {ms / 1000, ms % 1000 * MS_US};
  must(setsockopt(fd, SOL_SOCKET, option, &time, sizeof time), "setsockopt");
}
static inline void set_number(int fd, int option, int value) {
  must(setsockopt(fd, SOL_SOCKET, option, &value, sizeof value), "setsockopt");
}
static inline int64_t now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return now.tv_sec * 1000LL + now.tv_nsec / MS_NS;
}

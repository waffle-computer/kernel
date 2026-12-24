/* What the programs of this folder have in common. Each includes <signal.h> itself: the build looks for it in the `.c`. */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE /* For `struct ucred`. */
#endif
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
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

/*
 * What should come has come within `PATIENCE_MS`, also on a busy machine. After `AT_REST_MS` another process waits, as a
 * rule, and no case is wrong when it doesn't yet. `MOST_FILES` is what one message can hold on Linux.
 */
enum { PATIENCE_MS = 20000, AT_REST_MS = 50, MS_NS = 1000000, MOST_FILES = 253, ROOM = 64 };

/* Whole lines go out at once, so a fork copies none. */
static inline void begin(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  signal(SIGPIPE, SIG_IGN);
}
static inline void rest(void) {
  struct timespec time = {0, AT_REST_MS * MS_NS};
  while (nanosleep(&time, &time) != 0 && errno == EINTR) continue;
}

/* The C libraries word their messages differently. */
static inline const char *error_name(int error) {
  static const struct {
    int error;
    const char *name;
  } known[] = {
      {EACCES, "EACCES"},
      {EADDRINUSE, "EADDRINUSE"},
      {EAGAIN, "EAGAIN"},
      {EBADF, "EBADF"},
      {ECONNREFUSED, "ECONNREFUSED"},
      {ECONNRESET, "ECONNRESET"},
      {EDESTADDRREQ, "EDESTADDRREQ"},
      {EINVAL, "EINVAL"},
      {EISCONN, "EISCONN"},
      {EMFILE, "EMFILE"},
      {EMSGSIZE, "EMSGSIZE"},
      {ENETUNREACH, "ENETUNREACH"},
      {ENOBUFS, "ENOBUFS"},
      {ENOENT, "ENOENT"},
      {ENOTCONN, "ENOTCONN"},
      {EOPNOTSUPP, "EOPNOTSUPP"},
      {EPERM, "EPERM"},
      {EPIPE, "EPIPE"},
      {EPROTOTYPE, "EPROTOTYPE"},
  };
  for (size_t at = 0; at < sizeof known / sizeof *known; at++)
    if (known[at].error == error) return known[at].name;
  return strerror(error);
}
/*
 * What a call answered: a number, or the name of its error. A `printf` has at most one call that changes something, because
 * C doesn't say which argument comes first: gcc and clang differ.
 */
static inline const char *answer(long result) {
  static char texts[4][24];
  static int next;
  if (result < 0) return error_name(errno);
  char *text = texts[next++ % 4];
  snprintf(text, sizeof *texts, "%ld", result);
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
static inline void end(pid_t child) {
  if (child <= 1) give_up("a signal for no process");
  must(kill(child, SIGKILL), "kill");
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
static inline void tell(int fd) { must(write(fd, "!", 1), "a sign for another process"); }
static inline void hear(int fd) {
  char sign;
  ssize_t count;
  while ((count = read(fd, &sign, 1)) < 0 && errno == EINTR) continue;
  if (count != 1) give_up("no sign from another process");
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
enum { FAMILY_BYTES = offsetof(struct sockaddr_un, sun_path) };
static inline struct address at_path(const char *path) {
  struct address to = {.local = {.sun_family = AF_UNIX}};
  strcpy(to.local.sun_path, path);
  to.length = FAMILY_BYTES + strlen(path) + 1;
  return to;
}
/* A name that is in no folder. */
static inline struct address nowhere(const char *name) {
  struct address to = {.local = {.sun_family = AF_UNIX}};
  strcpy(to.local.sun_path + 1, name);
  to.length = FAMILY_BYTES + 1 + strlen(name);
  return to;
}
static inline struct address room_for_name(void) {
  struct address to;
  memset(&to, 0, sizeof to);
  to.length = sizeof to.local;
  return to;
}
static inline struct address name_of(int fd) {
  struct address name = room_for_name();
  must(getsockname(fd, &name.any, &name.length), "getsockname");
  return name;
}
static inline struct address peer_of(int fd) {
  struct address name = room_for_name();
  must(getpeername(fd, &name.any, &name.length), "getpeername");
  return name;
}
/* A Unix name as a text: `@` begins one that is in no folder. */
static inline const char *text_of(const struct address *name) {
  static char texts[4][sizeof(struct sockaddr_un) + 1];
  static int next;
  if (name->length <= FAMILY_BYTES) return "no name";
  char *text = texts[next++ % 4];
  int length = name->length - FAMILY_BYTES;
  snprintf(text, sizeof *texts, "%.*s", length, name->local.sun_path);
  if (name->local.sun_path[0]) return text;
  snprintf(text, sizeof *texts, "@%.*s", length - 1, name->local.sun_path + 1);
  return text;
}
static inline int bind_to(int fd, struct address to) { return bind(fd, &to.any, to.length); }
static inline int connect_to(int fd, struct address to) { return connect(fd, &to.any, to.length); }
static inline ssize_t send_to(int fd, const char *text, struct address to) {
  return sendto(fd, text, strlen(text), 0, &to.any, to.length);
}
static inline int socket_of(int family, int type) { return must(socket(family, type, 0), "socket"); }
static inline int bound(int type, struct address to) {
  int fd = socket_of(to.any.sa_family, type);
  must(bind_to(fd, to), "bind");
  return fd;
}
static inline int listening(struct address to) {
  int fd = bound(SOCK_STREAM, to);
  must(listen(fd, 4), "listen");
  return fd;
}
static inline int connected(int type, struct address to) {
  int fd = socket_of(to.any.sa_family, type);
  must(connect_to(fd, to), "connect");
  return fd;
}
static inline void pair_of(int type, int ends[2]) { must(socketpair(AF_UNIX, type, 0, ends), "socketpair"); }

static inline int waits_for(int fd, int events, int ms) {
  struct pollfd wait = {fd, events, 0};
  int count;
  while ((count = poll(&wait, 1, ms)) < 0 && errno == EINTR) continue;
  return count > 0 ? wait.revents : 0;
}
/* Whether it happens while somebody waits. A last look when the time is over doesn't count: nobody woke the one who waited. */
static inline int64_t now_ms(void) {
  struct timespec now;
  must(clock_gettime(CLOCK_MONOTONIC, &now), "clock_gettime");
  return now.tv_sec * 1000LL + now.tv_nsec / MS_NS;
}
static inline const char *is_woken(int fd, int events) {
  int64_t begin = now_ms();
  int seen = waits_for(fd, events, PATIENCE_MS);
  if (now_ms() - begin >= PATIENCE_MS) return "nobody woke it";
  return seen == events ? "woken" : "woken for something else";
}
/* All that `poll` has to say of it now. */
static inline const char *state_of(int fd) {
  static char text[32];
  int events = waits_for(fd, POLLIN | POLLOUT, 0);
  snprintf(text, sizeof text, "%s%s%s%s", events & POLLIN ? " IN" : "", events & POLLOUT ? " OUT" : "",
           events & POLLERR ? " ERR" : "", events & POLLHUP ? " HUP" : "");
  return text[0] ? text + 1 : "nothing";
}

/*
 * A pipe shows whether a file that nobody can see any more is closed: a message gets the writing end, and the reading
 * end says when no writer is left.
 */
struct witness {
  int reader;
  int writer;
};
static inline struct witness witness(void) {
  int ends[2];
  must(pipe(ends), "pipe");
  return (struct witness){ends[0], ends[1]};
}
static inline const char *is_now(struct witness of) { return waits_for(of.reader, POLLIN, 0) & POLLHUP ? "closed" : "open"; }
/* Linux looks for circles a little later. */
static inline const char *is_soon(struct witness of) {
  return waits_for(of.reader, POLLIN, PATIENCE_MS) & POLLHUP ? "closed" : "still open";
}

/* A message with files. */
struct parcel {
  ssize_t length;
  int flags;
  int count;
  int files[MOST_FILES];
  char bytes[ROOM + 1];
};
union control {
  struct cmsghdr first;
  char bytes[CMSG_SPACE((MOST_FILES + 1) * sizeof(int))];
};
static inline ssize_t send_files(int fd, const char *text, const int *files, int count) {
  union control control;
  memset(&control, 0, sizeof control);
  struct iovec part = {(char *)text, strlen(text)};
  struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1};
  message.msg_control = &control;
  message.msg_controllen = CMSG_SPACE(count * sizeof(int));
  control.first.cmsg_level = SOL_SOCKET;
  control.first.cmsg_type = SCM_RIGHTS;
  control.first.cmsg_len = CMSG_LEN(count * sizeof(int));
  memcpy(CMSG_DATA(&control.first), files, count * sizeof(int));
  return sendmsg(fd, &message, 0);
}
static inline ssize_t send_file(int fd, const char *text, int file) { return send_files(fd, text, &file, 1); }
/* `CMSG_SPACE` may have room for one more file than it was asked for. `CMSG_LEN` has not. */
static inline struct parcel take(int fd, size_t bytes, int files, int flags) {
  static union control control;
  struct parcel got = {0};
  struct iovec part = {got.bytes, bytes};
  struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1};
  memset(&control, 0, sizeof control);
  if (files > 0) message.msg_control = &control;
  if (files > 0) message.msg_controllen = CMSG_LEN(files * sizeof(int));
  got.length = recvmsg(fd, &message, flags);
  if (got.length < 0) return got;
  got.flags = message.msg_flags;
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  if (!header) return got;
  if (header->cmsg_level != SOL_SOCKET || header->cmsg_type != SCM_RIGHTS) give_up("another kind of control message");
  got.count = (header->cmsg_len - CMSG_LEN(0)) / sizeof(int);
  memcpy(got.files, CMSG_DATA(header), got.count * sizeof(int));
  return got;
}
static inline struct parcel take_all(int fd) { return take(fd, ROOM, MOST_FILES, 0); }
static inline int take_file(int fd) {
  struct parcel got = take_all(fd);
  if (got.count != 1) give_up("not one file");
  return got.files[0];
}
static inline void show(const char *what, struct parcel got) {
  if (got.length < 0) printf("%s: %s\n", what, error_name(errno));
  else
    printf("%s: \"%s\" with %d%s%s\n", what, got.bytes, got.count, got.flags & MSG_CTRUNC ? ", files cut" : "",
           got.flags & MSG_TRUNC ? ", bytes cut" : "");
}
/* The scenes of a program. Its first argument picks one. */
struct scene {
  const char *name;
  void (*play)(void);
};
static inline int play(const struct scene *scenes, size_t count, char **args) {
  begin();
  for (size_t at = 0; at < count; at++) {
    if (!args[1] || strcmp(args[1], scenes[at].name) != 0) continue;
    scenes[at].play();
    return 0;
  }
  puts("no such scene");
  return 2;
}

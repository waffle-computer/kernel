/* Descriptors sent through a Unix socket. */
#include "common.h"
#include <signal.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/uio.h>

/* The most that one message carries, on Linux as here. */
enum { MOST = 253 };
#ifdef ETOOMANYREFS
enum { TOO_MANY = ETOOMANYREFS };
#else
enum { TOO_MANY = ENOBUFS };
#endif
static union {
  char bytes[CMSG_SPACE((MOST + 1) * sizeof(int))];
  struct cmsghdr header;
} control;

static int send_all(int socket, const int *fds, int count, char word) {
  struct iovec part = {&word, 1};
  struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1};
  memset(&control, 0, sizeof control);
  message.msg_control = control.bytes;
  message.msg_controllen = CMSG_SPACE(count * sizeof(int));
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  header->cmsg_level = SOL_SOCKET;
  header->cmsg_type = SCM_RIGHTS;
  header->cmsg_len = CMSG_LEN(count * sizeof(int));
  memcpy(CMSG_DATA(header), fds, count * sizeof(int));
  return sendmsg(socket, &message, MSG_NOSIGNAL | MSG_DONTWAIT);
}
static int send_one(int socket, int fd, char word) { return send_all(socket, &fd, 1, word); }

struct received {
  int count, is_cut;
  char word;
  int fds[MOST];
};
/* With room for so many descriptors and bytes. */
static int receive_text(int socket, int room, int flags, char *text, size_t size, struct received *into) {
  struct iovec part = {text, size};
  struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1};
  memset(&control, 0, sizeof control);
  message.msg_control = room ? control.bytes : NULL;
  message.msg_controllen = room ? CMSG_LEN(room * sizeof(int)) : 0;
  into->count = 0;
  int result = recvmsg(socket, &message, flags);
  if (result < 0) return result;
  into->is_cut = (message.msg_flags & MSG_CTRUNC) != 0;
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  if (!header) return result;
  into->count = (header->cmsg_len - CMSG_LEN(0)) / sizeof(int);
  memcpy(into->fds, CMSG_DATA(header), into->count * sizeof(int));
  return result;
}
static int receive(int socket, int room, struct received *into) {
  *into = (struct received){0};
  return receive_text(socket, room, 0, &into->word, 1, into);
}
static int receive_one(int socket) {
  struct received one;
  need(receive(socket, 1, &one), "recvmsg");
  if (one.count == 1) return one.fds[0];
  printf("no descriptor came\n");
  fflush(stdout);
  _exit(97);
}
static void pair(int *ends) { need(socketpair(AF_UNIX, SOCK_STREAM, 0, ends), "socketpair"); }

static void writer(void) {
  int sockets[2], ends[2];
  pair(sockets);
  need(pipe(ends), "pipe");
  need(send_one(sockets[0], ends[1], 'w'), "sendmsg");
  close(ends[1]);
  printf("the pipe has no end yet: %d\n", !comes(ends[0], AT_REST_MS));
  int copy = receive_one(sockets[1]);
  tell(copy, 'x');
  close(copy);
  printf("it gives %c, ", hear(ends[0]));
  printf("then the end: %d\n", hear(ends[0]) == 0);
}
static void again(void) {
  int sockets[2];
  pair(sockets);
  for (int which = 0; which < 2; which++) {
    int ends[2], count = 0;
    need(pipe(ends), "pipe");
    for (int round = 0; round < 20; round++) {
      char word = 'a' + round;
      need(send_one(sockets[0], ends[which], 's'), "sendmsg");
      int copy = receive_one(sockets[1]);
      tell(which ? copy : ends[1], word);
      count += hear(which ? ends[0] : copy) == word;
      close(copy);
    }
    close(ends[1]);
    printf("the end for %s, bytes %d, then the end: %d\n", which ? "writing" : "reading", count, hear(ends[0]) == 0);
  }
}
static void forwarded(void) {
  int first[2], second[2], ends[2];
  pair(first);
  pair(second);
  need(pipe(ends), "pipe");
  pid_t middle = checked(fork());
  if (middle == 0) {
    close(first[0]);
    close(ends[0]);
    close(ends[1]);
    int copy = receive_one(first[1]);
    _exit(send_one(second[0], copy, 'f') == 1 ? 0 : 1);
  }
  need(send_one(first[0], ends[1], 'o'), "sendmsg");
  printf("the one between %s\n", news_of(middle, 0));
  pid_t last = checked(fork());
  if (last == 0) {
    close(second[0]);
    close(ends[0]);
    close(ends[1]);
    int copy = receive_one(second[1]);
    tell(copy, 'z');
    _exit(0);
  }
  close(ends[1]);
  printf("it gives %c, ", hear(ends[0]));
  printf("then the end: %d\n", hear(ends[0]) == 0);
  printf("the last one %s\n", news_of(last, 0));
}
static void refused(void) {
  int sockets[2], ends[2], many[MOST + 1];
  pair(sockets);
  need(pipe(ends), "pipe");
  int with_closed[] = {ends[0], dup(ends[0])};
  close(with_closed[1]);
  say("one of two is closed", send_all(sockets[0], with_closed, 2, 'c'));
  for (int each = 0; each <= MOST; each++) many[each] = ends[0];
  say("more than fit", send_all(sockets[0], many, MOST + 1, 'm'));
  printf("nothing was sent: %d\n", !comes(sockets[1], 0));
}
static void sends_socket(void) {
  int sockets[2];
  pair(sockets);
  say("a socket", send_one(sockets[0], sockets[0], 's'));
}
static void cut(void) {
  int sockets[2], ends[2];
  struct received got;
  pair(sockets);
  need(pipe(ends), "pipe");
  int three[] = {ends[0], ends[1], ends[1]}, before = count_open();
  for (int room = 0; room < 2; room++) {
    need(send_all(sockets[0], three, 3, 'c'), "sendmsg");
    need(receive(sockets[1], room, &got), "recvmsg");
    printf("room for %d: got %d, cut %d, new descriptors %d\n", room, got.count, got.is_cut, count_open() - before);
    if (got.count) close(got.fds[0]);
  }
  need(send_one(sockets[0], ends[1], 'r'), "sendmsg");
  close(ends[1]);
  printf("a plain read: %c, ", hear(sockets[1]));
  printf("and nobody can write any more: %d\n", hear(ends[0]) == 0);
  tell(sockets[0], 'n');
  need(receive(sockets[1], 1, &got), "recvmsg");
  printf("the next message: %c, got %d, cut %d\n", got.word, got.count, got.is_cut);
}
static void most(void) {
  int sockets[2], ends[2], many[MOST];
  static struct received got;
  pair(sockets);
  need(pipe(ends), "pipe");
  for (int each = 0; each < MOST; each++) many[each] = ends[1];
  need(send_all(sockets[0], many, MOST, 'm'), "sendmsg");
  need(receive(sockets[1], MOST, &got), "recvmsg");
  int is_rising = 1, works = 0;
  for (int each = 1; each < got.count; each++) is_rising &= got.fds[each] > got.fds[each - 1];
  for (int each = 0; each < got.count; each++) {
    tell(got.fds[each], 'x');
    works += hear(ends[0]) == 'x';
  }
  printf("got %d, cut %d, each another number: %d, working %d\n", got.count, got.is_cut, is_rising, works);
}
/* How many may be on their way for one sender. It counts all of its sockets together. */
static void quota(void) {
  int sockets[2][2], ends[2], many[MOST], sent = 0;
  static struct received got;
  struct rlimit limit;
  need(getrlimit(RLIMIT_NOFILE, &limit), "getrlimit");
  if (limit.rlim_cur > 1024) limit.rlim_cur = 1024;
  need(setrlimit(RLIMIT_NOFILE, &limit), "setrlimit");
  pair(sockets[0]);
  pair(sockets[1]);
  need(pipe(ends), "pipe");
  for (int each = 0; each < MOST; each++) many[each] = ends[1];
  while (sent < 20 && send_all(sockets[sent % 2][0], many, MOST, 'q') == 1) sent++;
  /* Linux says ETOOMANYREFS, and docs/host-abi.md ENOBUFS. */
  int is_refused = sent < 20 && (errno == TOO_MANY || errno == ENOBUFS);
  printf("sent more than 3 times: %d, then refused: %d\n", sent > 3, is_refused);
  for (int each = 0; each < sent; each++) {
    need(receive(sockets[each % 2][1], MOST, &got), "recvmsg");
    for (int fd = 0; fd < got.count; fd++) close(got.fds[fd]);
  }
  say("after all were received", send_all(sockets[0][0], many, MOST, 'q'));
}

/* A look at a message gives a descriptor too, and the message still has its own. */
static void peeked(void) {
  int sockets[2], ends[2], fds[2];
  char word;
  struct received got;
  pair(sockets);
  need(pipe(ends), "pipe");
  need(send_one(sockets[0], ends[1], 'p'), "sendmsg");
  close(ends[1]);
  for (int each = 0; each < 2; each++) {
    need(receive_text(sockets[1], 1, each ? 0 : MSG_PEEK, &word, 1, &got), "recvmsg");
    fds[each] = got.fds[0];
    printf("%s: %c, descriptors %d\n", each ? "taken" : "looked at", word, got.count);
  }
  printf("they have two numbers: %d\n", fds[0] != fds[1]);
  for (int each = 0; each < 2; each++) {
    tell(fds[each], '1' + each);
    close(fds[each]);
    printf("the pipe gives %c\n", hear(ends[0]));
  }
  printf("then the end: %d\n", hear(ends[0]) == 0);
}
/* A read with room for all bytes stops behind the ones that a descriptor came with. */
static void bounded(void) {
  int sockets[2], ends[2];
  struct received got;
  pair(sockets);
  need(pipe(ends), "pipe");
  tell(sockets[0], 'a');
  need(send_one(sockets[0], ends[0], 'b'), "sendmsg");
  need(send_one(sockets[0], ends[1], 'c'), "sendmsg");
  tell(sockets[0], 'd');
  for (int each = 0; each < 3; each++) {
    char text[8] = {0};
    need(receive_text(sockets[1], 4, MSG_DONTWAIT, text, sizeof text - 1, &got), "recvmsg");
    printf("%s, descriptors %d\n", text, got.count);
  }
}
/* Two come, and only one number is free. */
static void no_number(void) {
  int sockets[2], ends[2], fd, last = -1;
  struct received got;
  struct rlimit limit;
  pair(sockets);
  need(pipe(ends), "pipe");
  need(send_all(sockets[0], ends, 2, 'n'), "sendmsg");
  need(getrlimit(RLIMIT_NOFILE, &limit), "getrlimit");
  limit.rlim_cur = 32;
  need(setrlimit(RLIMIT_NOFILE, &limit), "setrlimit");
  while ((fd = dup(ends[0])) >= 0) last = fd;
  close(last);
  need(receive(sockets[1], 2, &got), "recvmsg");
  printf("got %d, at the free one: %d, cut %d\n", got.count, got.fds[0] == last, got.is_cut);
}

static void nothing(int signal) {}
static void interrupted(void) {
  int sockets[2], asks[2];
  pair(sockets);
  need(pipe(asks), "pipe");
  struct sigaction action = {.sa_handler = nothing};
  sigaction(SIGUSR1, &action, NULL);
  pid_t parent = getpid(), child = checked(fork());
  if (child == 0) {
    close(asks[1]);
    while (!comes(asks[0], 2)) send_to(parent, SIGUSR1);
    _exit(0);
  }
  char room[8];
  struct iovec part = {room, sizeof room};
  struct msghdr message = {
      .msg_iov = &part, .msg_iovlen = 1, .msg_control = control.bytes, .msg_controllen = sizeof control.bytes};
  say("recvmsg with MSG_WAITALL that a signal ends", recvmsg(sockets[1], &message, MSG_WAITALL));
  close(asks[1]);
  printf("%s\n", news_of(child, 0));
}

static const struct scene SCENES[] = {
    {"writer", writer}, {"again", again}, {"forwarded", forwarded},     {"refused", refused},         {"cut", cut},
    {"most", most},     {"quota", quota}, {"interrupted", interrupted}, {"sends-socket", sends_socket}, {"peeked", peeked}, {"bounded", bounded}, {"no-number", no_number},
};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }

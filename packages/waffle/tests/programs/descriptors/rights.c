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
/*
 * How many may be on their way for one user. It counts all sockets together, and those of other programs too. So one that
 * was refused early may try again.
 */
static int is_too_many(void) { return errno == TOO_MANY || errno == ENOBUFS; }
static int sent_until_refused(int sockets[2][2], const int *many) {
  static struct received got;
  int sent = 0, is_refused;
  while (sent < 20 && send_all(sockets[sent % 2][0], many, MOST, 'q') == 1) sent++;
  is_refused = sent < 20 && is_too_many();
  for (int each = 0; each < sent; each++) {
    need(receive(sockets[each % 2][1], MOST, &got), "recvmsg");
    for (int fd = 0; fd < got.count; fd++) close(got.fds[fd]);
  }
  return is_refused ? sent : -1;
}
static void quota(void) {
  int sockets[2][2], ends[2], many[MOST], sent;
  struct rlimit limit;
  need(getrlimit(RLIMIT_NOFILE, &limit), "getrlimit");
  if (limit.rlim_cur > 1024) limit.rlim_cur = 1024;
  need(setrlimit(RLIMIT_NOFILE, &limit), "setrlimit");
  pair(sockets[0]);
  pair(sockets[1]);
  need(pipe(ends), "pipe");
  for (int each = 0; each < MOST; each++) many[each] = ends[1];
  long long end = clock_ms() + PATIENCE_MS;
  while ((sent = sent_until_refused(sockets, many)) >= 0 && sent <= 3 && clock_ms() < end) rest(1);
  printf("sent more than 3 times: %d, then refused: %d\n", sent > 3, sent >= 0);
  int result;
  while ((result = send_all(sockets[0][0], many, MOST, 'q')) < 0 && is_too_many() && clock_ms() < end) rest(1);
  say("after all were received", result);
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
    {"again", again}, {"forwarded", forwarded}, {"quota", quota}, {"interrupted", interrupted},
};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }

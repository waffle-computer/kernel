/*
 * Large messages that end in the middle, because the other half goes, or a time limit or a signal ends the wait. The part
 * that was moved is the answer. Whatever is wrong comes with the next call, and SIGPIPE only then.
 */
#include "other-half.h"
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>

/* More than any socket or pipe holds. */
#define HUGE_ONE (4 << 20)
/* A lane moves so much at a time, and every socket holds it. */
#define A_PIECE 65536
#define PART 100000
static char huge[HUGE_ONE];

/* The other half has one end of a connection. */
static int sends(int fd) {
  fill(large, PART);
  for (size_t done = 0; done < PART;) {
    ssize_t n = send(fd, large + done, PART - done, 0);
    if (n <= 0) return 1;
    done += n;
  }
  return 0;
}
static int reads(int fd) {
  return recv(fd, copy, PART, MSG_WAITALL) != PART;
}
/* It goes as soon as something has come, and takes none of it. */
static int looks(int fd) {
  return recv(fd, copy, 1, MSG_PEEK) != 1;
}
static pid_t with(int *mine, const char *role) {
  int ends[2];
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, ends)) exit(1);
  int its = dup(ends[1]);
  pid_t pid = start_with(role, its);
  close(its), close(ends[1]);
  *mine = ends[0];
  return pid;
}

/* How large it is depends on how much a socket holds. */
static void part_of(const char *what, long result) {
  if (result > 0 && result < HUGE_ONE) printf("%s: a part\n", what);
  else say(what, result);
}
static void it_goes(void) {
  int fd;
  handle(SIGPIPE, count, 0);
  pid_t other = with(&fd, "reads");
  part_of("send, and it reads a part", send(fd, huge, HUGE_ONE, 0));
  ended(other);
  printf("SIGPIPE %d\n", (int)handled);
  say("send once more", send(fd, huge, HUGE_ONE, 0));
  printf("SIGPIPE %d\n", (int)handled);
  close(fd);

  handled = 0;
  other = with(&fd, "looks");
  part_of("send, and it reads nothing", send(fd, huge, HUGE_ONE, 0));
  ended(other);
  printf("SIGPIPE %d\n", (int)handled);
  close(fd);

  other = with(&fd, "sends");
  say("recv all, and it ends", recv(fd, copy, LARGE, MSG_WAITALL));
  say("right", right(copy, PART));
  say("recv once more", recv(fd, copy, LARGE, MSG_WAITALL));
  ended(other), close(fd);
}
/* Both ends are here, so nobody reads what is sent, and nothing comes after the first piece. */
static void nobody_comes(void) {
  int ends[2];
  struct timeval limit = {.tv_usec = 40000};
  socketpair(AF_UNIX, SOCK_STREAM, 0, ends);
  setsockopt(ends[0], SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit);
  setsockopt(ends[0], SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof limit);
  fill(large, A_PIECE);
  say("send a piece", send(ends[1], large, A_PIECE, 0));
  say("recv all, with a time limit", recv(ends[0], copy, LARGE, MSG_WAITALL));
  say("right", right(copy, A_PIECE));
  say("recv once more", recv(ends[0], copy, LARGE, MSG_WAITALL));
  part_of("send, with a time limit", send(ends[0], huge, HUGE_ONE, 0));
  say("send once more", send(ends[0], huge, HUGE_ONE, 0));
  close(ends[0]), close(ends[1]);
}
static void a_signal_comes(void) {
  int ends[2], line[2];
  socketpair(AF_UNIX, SOCK_STREAM, 0, ends);
  if (pipe(line)) exit(1);
  handle(SIGUSR1, count, 0);
  pid_t sender = keep_signalling(SIGUSR1);
  send(ends[1], large, A_PIECE, 0);
  say("recv all, with a signal", recv(ends[0], copy, LARGE, MSG_WAITALL));
  part_of("send, with a signal", send(ends[0], huge, HUGE_ONE, 0));
  part_of("write, with a signal", write(line[1], huge, HUGE_ONE));
  quiet(sender);
  close(ends[0]), close(ends[1]), close(line[0]), close(line[1]);
}
static void lengths(void) {
  int ends[2];
  struct sockaddr_un name;
  char value[16];
  socketpair(AF_UNIX, SOCK_STREAM, 0, ends);
  socklen_t length = sizeof name;
  say("getsockname", getsockname(ends[0], (struct sockaddr *)&name, &length));
  printf("length %d\n", (int)length);
  length = sizeof value;
  say("getsockopt", getsockopt(ends[0], SOL_SOCKET, SO_TYPE, value, &length));
  printf("length %d\n", (int)length);
  close(ends[0]), close(ends[1]);
}

int main(int count, char **arguments) {
  self = arguments[0];
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (count == 3) {
    const char *role = arguments[1], *word = arguments[2];
    if (!strcmp(role, "sends")) return sends(atoi(word));
    if (!strcmp(role, "reads")) return reads(atoi(word));
    if (!strcmp(role, "looks")) return looks(atoi(word));
    return send_signal(role, word);
  }
  it_goes();
  nobody_comes();
  a_signal_comes();
  lengths();
  return 0;
}

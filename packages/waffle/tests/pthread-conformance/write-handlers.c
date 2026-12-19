// A signal handler that closes or replaces the descriptor of a blocked write or read, in a program
// without threads, compared with Linux. Only a handler can do that there, and it runs after the call ended,
// so such a program asks for no hold on the descriptor.
#define _GNU_SOURCE
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include "../fixtures/libc-fixture.h"

#define REQUIRE(expr) check((expr), #expr)

enum { SIZE = 1 << 20, SMALL = 8192, SETTLE_MS = 50 };

static unsigned char data[SIZE], sink[SIZE];
static int ends[2], other[2];
static int closing, handled;
/** The end the blocked call uses, 0 to read and 1 to write. */
static int used;

static void signal_soon(void) {
  struct itimerval once = {.it_value = {.tv_usec = SETTLE_MS * 1000}};
  REQUIRE(setitimer(ITIMER_REAL, &once, NULL) == 0);
}

static void on_signal(int number) {
  (void)number;
  // The write has not begun on a slow machine: try again later.
  struct pollfd entry = {ends[0], POLLIN, 0};
  if (used == 1 && poll(&entry, 1, 0) != 1) return signal_soon();
  handled++;
  int result = closing ? close(ends[used]) : dup2(other[used], ends[used]);
  if (result < 0) _exit(92);
}

/** Pass end `used` through a socket, so that the program holds it as another one's. */
static void receive_end(void) {
  int sockets[2];
  REQUIRE(socketpair(AF_UNIX, SOCK_STREAM, 0, sockets) == 0);
  union {
    char bytes[CMSG_SPACE(sizeof(int))];
    struct cmsghdr align;
  } control = {0};
  char byte = 'x';
  struct iovec part = {&byte, 1};
  struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1, .msg_control = control.bytes,
                           .msg_controllen = sizeof control.bytes};
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  header->cmsg_level = SOL_SOCKET;
  header->cmsg_type = SCM_RIGHTS;
  header->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(header), &ends[used], sizeof(int));
  REQUIRE(sendmsg(sockets[0], &message, 0) == 1);
  REQUIRE(close(ends[used]) == 0);
  memset(control.bytes, 0, sizeof control.bytes);
  message.msg_controllen = sizeof control.bytes;
  REQUIRE(recvmsg(sockets[1], &message, 0) == 1);
  REQUIRE((header = CMSG_FIRSTHDR(&message)) != NULL);
  memcpy(&ends[used], CMSG_DATA(header), sizeof(int));
  REQUIRE(close(sockets[0]) == 0 && close(sockets[1]) == 0);
}

/** Every byte the pipe holds, which must start with `data`. */
static long held(int fd) {
  long total = 0;
  struct pollfd entry = {fd, POLLIN, 0};
  while (poll(&entry, 1, SETTLE_MS) == 1 && (entry.revents & POLLIN)) {
    ssize_t count = read(fd, sink, SIZE);
    if (count <= 0) break;
    REQUIRE(total + count <= SIZE && memcmp(sink, data + total, (size_t)count) == 0);
    total += count;
  }
  return total;
}

static void open_pipes(int received, int flags) {
  struct sigaction action = {.sa_handler = on_signal, .sa_flags = flags};
  REQUIRE(sigaction(SIGALRM, &action, NULL) == 0);
  REQUIRE(pipe(ends) == 0 && pipe(other) == 0);
  if (received) receive_end();
  handled = 0;
}

static void blocked_read(int received) {
  used = 0;
  open_pipes(received, SA_RESTART);
  REQUIRE(write(other[1], data, 64) == 64);
  signal_soon();
  ssize_t count = read(ends[0], sink, 64);
  int error = errno;
  say("%s, read with SA_RESTART: %zd, EBADF %d, handlers %d\n", closing ? "close" : "dup2", count,
      count < 0 && error == EBADF, handled);
  if (!closing) REQUIRE(close(ends[0]) == 0);
  REQUIRE(close(ends[1]) == 0 && close(other[0]) == 0 && close(other[1]) == 0);
}

static void blocked_write(const char *name, int received, int fill, int flags) {
  used = 1;
  open_pipes(received, flags);
  long filled = 0;
  if (fill) {
    REQUIRE(fcntl(ends[1], F_SETFL, O_NONBLOCK) == 0);
    REQUIRE((filled = write(ends[1], data, SIZE)) > 0);
    REQUIRE(fcntl(ends[1], F_SETFL, 0) == 0);
  }
  signal_soon();
  size_t asked = fill ? SMALL : SIZE;
  ssize_t count = write(ends[1], data, asked);
  int error = errno;
  const char *how = count == (ssize_t)asked ? "all" : count > 0 ? "part" : "none";
  say("%s, %s: %s, EBADF %d, handlers %d", closing ? "close" : "dup2", name, how,
      count < 0 && error == EBADF, handled);
  long first = held(ends[0]), second = held(other[0]);
  say(", counted bytes in the first pipe %d, in the other %d\n",
      first == filled + (fill || count < 0 ? 0 : count), second == (fill && count > 0 ? count : 0));
  if (!closing) REQUIRE(close(ends[1]) == 0);
  REQUIRE(close(ends[0]) == 0 && close(other[0]) == 0 && close(other[1]) == 0);
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  int received = !strcmp(argv[1], "received");
  for (int i = 0; i < SIZE; i++) data[i] = (unsigned char)((i * 31) ^ (i >> 8) ^ (i >> 16));
  for (closing = 0; closing < 2; closing++) {
    blocked_write("after a part", received, 0, 0);
    blocked_write("after a part with SA_RESTART", received, 0, SA_RESTART);
    // Nothing moved, so the call starts again, on whatever the descriptor is now.
    blocked_write("before any byte with SA_RESTART", received, 1, SA_RESTART);
    blocked_read(received);
  }
  return 0;
}

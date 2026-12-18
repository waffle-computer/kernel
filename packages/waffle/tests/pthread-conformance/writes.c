// A blocking write that does not fit at once, compared with Linux. Each mode writes more than one
// kind of stream holds and prints how the write ended, never a byte count, since the buffers of the
// two systems differ. Every reader also checks that it got exactly the bytes the write counted.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <termios.h>
#include <time.h>
#include "fixture.h"

enum { SIZE = 3 << 20, SETTLE_MS = 20, NOTHING = -2 };
enum kind { PIPE, FIFO, UNIX, PTY };
enum shape { PLAIN, VECTORS, RIGHTS };

static unsigned char data[SIZE], sink[SIZE];
static int ends[2];
static int kind;
static pthread_t initial;
static int on_main;

static enum shape shape;
static atomic_int writing;
static atomic_long returned;
static atomic_int failure;
static atomic_int handled, broken;
static long received;

static void sleep_ms(long ms) {
  struct timespec delay = {ms / 1000, (ms % 1000) * 1000000L};
  while (nanosleep(&delay, &delay) != 0 && errno == EINTR) {
  }
}

static void on_signal(int number) {
  (void)number;
  atomic_fetch_add(&handled, 1);
}
static void on_broken(int number) {
  (void)number;
  atomic_fetch_add(&broken, 1);
}
static void handle(int number, void (*handler)(int), int flags) {
  struct sigaction action = {.sa_handler = handler, .sa_flags = flags};
  REQUIRE(sigaction(number, &action, NULL) == 0);
}

static void open_fifo(void) {
  static int made;
  char path[64];
  snprintf(path, sizeof path, "fifo-%d-%d", (int)getpid(), made++);
  REQUIRE(mkfifo(path, 0600) == 0);
  int both = open(path, O_RDWR);
  REQUIRE(both >= 0);
  REQUIRE((ends[0] = open(path, O_RDONLY)) >= 0);
  REQUIRE((ends[1] = open(path, O_WRONLY)) >= 0);
  REQUIRE(close(both) == 0 && unlink(path) == 0);
}

static void open_pty(void) {
  REQUIRE((ends[0] = posix_openpt(O_RDWR | O_NOCTTY)) >= 0);
  REQUIRE(grantpt(ends[0]) == 0 && unlockpt(ends[0]) == 0);
  REQUIRE((ends[1] = open(ptsname(ends[0]), O_RDWR | O_NOCTTY)) >= 0);
  struct termios raw;
  REQUIRE(tcgetattr(ends[1], &raw) == 0);
  cfmakeraw(&raw);
  REQUIRE(tcsetattr(ends[1], TCSANOW, &raw) == 0);
}

static void open_stream(void) {
  if (kind == PIPE) REQUIRE(pipe(ends) == 0);
  if (kind == FIFO) open_fifo();
  if (kind == UNIX) REQUIRE(socketpair(AF_UNIX, SOCK_STREAM, 0, ends) == 0);
  if (kind == PTY) open_pty();
  received = 0;
  atomic_store(&handled, 0);
  atomic_store(&broken, 0);
}

/** The descriptor a message carries: a pipe end, which both systems can pass on. */
static int passed[2];

static ssize_t send_rights(int fd) {
  union {
    char bytes[CMSG_SPACE(sizeof(int))];
    struct cmsghdr align;
  } control = {0};
  struct iovec whole = {data, SIZE};
  struct msghdr message = {.msg_iov = &whole, .msg_iovlen = 1, .msg_control = control.bytes,
                           .msg_controllen = sizeof control.bytes};
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  header->cmsg_level = SOL_SOCKET;
  header->cmsg_type = SCM_RIGHTS;
  header->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(header), &passed[1], sizeof(int));
  return sendmsg(fd, &message, 0);
}

static ssize_t write_shape(int fd) {
  if (shape == RIGHTS) return send_rights(fd);
  if (shape == PLAIN) return write(fd, data, SIZE);
  enum { FIRST = 5000, SECOND = 1 << 20 };
  struct iovec parts[] = {{data, FIRST}, {data, 0}, {data + FIRST, SECOND},
                          {data + FIRST + SECOND, SIZE - FIRST - SECOND}};
  return writev(fd, parts, 4);
}

static void *write_all(void *arg) {
  atomic_store(&returned, NOTHING);
  atomic_store(&writing, 1);
  ssize_t count = write_shape(ends[1]);
  atomic_store(&failure, count < 0 ? errno : 0);
  atomic_store(&returned, count);
  // glibc returns what a canceled write moved, and the next cancellation point ends the thread.
  pthread_testcancel();
  return arg;
}

static int done(void) { return atomic_load(&returned) != NOTHING; }

static const char *error_name(int error) {
  if (error == EPIPE) return "EPIPE";
  if (error == EIO) return "EIO";
  return error == EAGAIN ? "EAGAIN" : strerror(error);
}

static const char *outcome(void) {
  if (!done()) return "blocked";
  long count = atomic_load(&returned);
  if (count == SIZE) return "all";
  return count > 0 ? "part" : error_name(atomic_load(&failure));
}

/** Read what is there. The bytes must be the next ones of `data`. */
static int take(int fd, size_t most) {
  struct pollfd entry = {fd, POLLIN, 0};
  if (poll(&entry, 1, 1) != 1 || !(entry.revents & POLLIN)) return 0;
  ssize_t count = read(fd, sink, most);
  if (count <= 0) return 0;
  REQUIRE(received + count <= SIZE);
  REQUIRE(memcmp(sink, data + received, (size_t)count) == 0);
  received += count;
  return 1;
}

/** Wait until the write has moved some bytes and has no more room. */
static void await_full(void) {
  while (!atomic_load(&writing)) sleep_ms(1);
  struct pollfd entry = {ends[0], POLLIN, 0};
  while (poll(&entry, 1, SETTLE_MS) != 1) {
    if (!done()) continue;
    say("ended before it moved a byte: %s\n", outcome());
    exit(1);
  }
  sleep_ms(SETTLE_MS);
}

/** Read until the write ended, then whatever it left. */
static void drain(int fd) {
  while (!done()) take(fd, SIZE);
  while (take(fd, SIZE)) {
  }
}

static void *(*act)(void *);
static void *after_full(void *arg) {
  await_full();
  return act(arg);
}

/**
 * Before version 2.41, glibc ends a canceled thread inside the write and loses the count (glibc bug
 * 12683). What the stream holds then stands for it. Waffle has to return the count.
 */
static void recover_lost_count(void) {
#ifdef __GLIBC__
  if (done()) return;
  while (take(ends[0], SIZE)) {
  }
  atomic_store(&returned, received);
#endif
}

/** Run the write on the main thread or on another one, with `other` beside it. */
static int run(const char *name, void *(*other)(void *)) {
  atomic_store(&writing, 0);
  atomic_store(&returned, NOTHING);
  act = other;
  int canceled = 0;
  if (on_main) {
    initial = pthread_self();
    pthread_t beside = start(after_full, NULL);
    write_all(NULL);
    join(beside);
  } else {
    initial = start(write_all, NULL);
    after_full(NULL);
    canceled = join(initial) == PTHREAD_CANCELED;
    if (canceled) recover_lost_count();
  }
  say("%s: %s", name, outcome());
  return canceled;
}

static void finish(int reader) {
  if (reader >= 0) {
    drain(reader);
    long count = atomic_load(&returned);
    say(", received what was written %d\n", received == (count < 0 ? 0 : count));
    REQUIRE(close(reader) == 0);
  }
  REQUIRE(close(ends[1]) == 0);
}

static void *read_all(void *arg) {
  // One small read first: a write that ends here has moved only part of its bytes.
  take(ends[0], 64);
  sleep_ms(SETTLE_MS);
  drain(ends[0]);
  return arg;
}

static void whole(const char *name, enum shape asked) {
  open_stream();
  shape = asked;
  if (shape == RIGHTS) REQUIRE(pipe(passed) == 0);
  run(name, read_all);
  if (shape == RIGHTS) REQUIRE(close(passed[0]) == 0 && close(passed[1]) == 0);
  shape = PLAIN;
  finish(ends[0]);
}

static void *send_signal(void *arg) {
  REQUIRE(pthread_kill(initial, SIGUSR1) == 0);
  sleep_ms(SETTLE_MS);
  // Without a handler the write goes on, so it needs a reader.
  if (!atomic_load(&handled)) drain(ends[0]);
  return arg;
}

static void interrupted(const char *name, void (*handler)(int), int flags) {
  handle(SIGUSR1, handler, flags);
  open_stream();
  run(name, send_signal);
  say(", handlers %d", atomic_load(&handled));
  finish(ends[0]);
}

static void *close_reader(void *arg) {
  REQUIRE(close(ends[0]) == 0);
  return arg;
}

static void last_reader(void) {
  open_stream();
  run("last reader leaves", close_reader);
  // Waffle sends SIGPIPE to the main thread only.
  if (on_main) say(", SIGPIPE %d", atomic_load(&broken));
  atomic_store(&broken, 0);
  errno = 0;
  ssize_t count = write(ends[1], data, 1);
  say(", next write %zd %s", count, count < 0 ? error_name(errno) : "");
  if (on_main) say(", SIGPIPE %d", atomic_load(&broken));
  say("\n");
  finish(-1);
}

static int replacement[2];

static void *replace_writer(void *arg) {
  REQUIRE(dup2(replacement[1], ends[1]) == ends[1]);
  sleep_ms(SETTLE_MS);
  take(ends[0], 64);
  sleep_ms(SETTLE_MS);
  drain(ends[0]);
  return arg;
}

static void replaced(void) {
  open_stream();
  REQUIRE(pipe(replacement) == 0);
  run("replaced", replace_writer);
  struct pollfd entry = {replacement[0], POLLIN, 0};
  say(", replacement readable %d", poll(&entry, 1, 0));
  REQUIRE(close(replacement[0]) == 0 && close(replacement[1]) == 0);
  finish(ends[0]);
}

static void *cancel_writer(void *arg) {
  REQUIRE(pthread_cancel(initial) == 0);
  return arg;
}

static void canceled(void) {
  open_stream();
  int ended = run("canceled", cancel_writer);
  say(", then canceled %d", ended);
  finish(ends[0]);
}

static void *write_atomic(void *arg) {
  atomic_store(&writing, 1);
  atomic_store(&returned, write(ends[1], data, PIPE_BUF));
  return arg;
}

/** A nonblocking write takes what fits. A write of up to PIPE_BUF bytes never goes in parts. */
static void nonblocking_and_atomic(void) {
  open_stream();
  int flags = fcntl(ends[1], F_GETFL);
  REQUIRE(fcntl(ends[1], F_SETFL, flags | O_NONBLOCK) == 0);
  ssize_t first = write(ends[1], data, SIZE);
  ssize_t second = write(ends[1], data, SIZE);
  say("nonblocking: %s then %s\n", first > 0 && first < SIZE ? "part" : "other",
      second < 0 ? error_name(errno) : "other");
  REQUIRE(fcntl(ends[1], F_SETFL, flags) == 0);
  atomic_store(&writing, 0);
  atomic_store(&returned, NOTHING);
  pthread_t thread = start(write_atomic, NULL);
  await_full();
  REQUIRE(read(ends[0], sink, 64) == 64);
  sleep_ms(SETTLE_MS);
  int early = done();
  long left = first - 64 + PIPE_BUF;
  while (left > 0) {
    ssize_t count = read(ends[0], sink, SIZE);
    REQUIRE(count > 0);
    left -= count;
  }
  join(thread);
  say("PIPE_BUF: ended with 64 bytes free %d, count %ld, left over %ld\n", early,
      atomic_load(&returned), left);
  REQUIRE(close(ends[0]) == 0 && close(ends[1]) == 0);
}

static void every_case(void) {
  say("%s thread\n", on_main ? "main" : "other");
  whole("write", PLAIN);
  whole("writev", VECTORS);
  if (kind == UNIX) whole("sendmsg with a descriptor", RIGHTS);
  interrupted("signal", on_signal, 0);
  interrupted("signal with SA_RESTART", on_signal, SA_RESTART);
  interrupted("ignored signal", SIG_IGN, 0);
  last_reader();
  replaced();
  if (!on_main) canceled();
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  static const char *const names[] = {"pipe", "fifo", "unix", "pty"};
  for (kind = 0; kind < 4; kind++)
    if (!strcmp(argv[1], names[kind])) break;
  if (kind == 4) return 2;
  for (int i = 0; i < SIZE; i++) data[i] = (unsigned char)((i * 31) ^ (i >> 8) ^ (i >> 16));
  handle(SIGPIPE, on_broken, 0);
  for (on_main = 0; on_main < 2; on_main++) every_case();
  if (kind == PIPE || kind == FIFO) nonblocking_and_atomic();
  return 0;
}

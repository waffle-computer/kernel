// Once close() or dup2() returns, every thread sees the end closed: read, write, poll and
// epoll_wait. The same program runs on Linux; both print close-visibility.expected.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <pty.h>
#include <semaphore.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/epoll.h>
#include <sys/stat.h>
#include <unistd.h>

// In the working directory, which each run has to itself: two runs must not share the FIFO.
#define FIFO "close-visibility.fifo"
// A stale answer is a race: one round rarely shows it.
#define ROUNDS 100
#define SETTLE_US 2000
#define SETTLE_ROUNDS 5000
// More than a pipe holds, so the write waits for the reader.
#define LARGE_WRITE 300000
#define MAX_TRIES 100

#define CHECK(expression)                                                        \
  do {                                                                           \
    if (!(expression)) {                                                         \
      printf("line %d: %s failed: errno %d\n", __LINE__, #expression, errno);    \
      exit(1);                                                                   \
    }                                                                            \
  } while (0)

#include "thread-asleep.h"

enum kind { PIPE, FIFO_ENDS, TERMINAL, KINDS };
enum closer { CLOSE, CLOSE_OTHER_THREAD, DUP2, DUP2_OTHER_THREAD, CLOSERS };
enum observer { READ, WRITE, POLL_READER, POLL_WRITER, EPOLL, OBSERVERS };

static const char *kind_names[] = {"pipe", "fifo", "terminal"};
static const char *closer_names[] = {"close", "close in a thread", "dup2", "dup2 in a thread"};
static const char *observer_names[] = {"read", "write", "poll reader", "poll writer", "epoll"};

struct ends {
  int reader;
  int writer;
};

struct closing {
  int fd;
  int over;
};

static int null_fd;
// One thread makes every close of another thread, so a round does not pay for a new thread.
static struct closing handed;
static sem_t close_now;
static sem_t close_done;

static void nonblocking(int fd) { CHECK(fcntl(fd, F_SETFL, O_NONBLOCK) == 0); }

// A terminal's reader is its master and its writer is the slave.
static struct ends open_ends(enum kind kind) {
  int fds[2];
  switch (kind) {
  case PIPE:
    CHECK(pipe(fds) == 0);
    break;
  case FIFO_ENDS:
    CHECK((fds[0] = open(FIFO, O_RDONLY | O_NONBLOCK)) >= 0);
    CHECK((fds[1] = open(FIFO, O_WRONLY | O_NONBLOCK)) >= 0);
    break;
  default:
    CHECK(openpty(&fds[0], &fds[1], NULL, NULL, NULL) == 0);
  }
  nonblocking(fds[0]);
  nonblocking(fds[1]);
  return (struct ends){fds[0], fds[1]};
}

static void run_closing(struct closing closing) {
  if (closing.over)
    CHECK(dup2(null_fd, closing.fd) == closing.fd);
  else
    CHECK(close(closing.fd) == 0);
}

static void *closer_thread(void *argument) {
  (void)argument;
  for (;;) {
    CHECK(sem_wait(&close_now) == 0);
    if (handed.fd < 0) return NULL;
    run_closing(handed);
    CHECK(sem_post(&close_done) == 0);
  }
}

static void close_end(int fd, enum closer closer) {
  struct closing closing = {fd, closer == DUP2 || closer == DUP2_OTHER_THREAD};
  if (closer == CLOSE || closer == DUP2) {
    run_closing(closing);
    return;
  }
  handed = closing;
  CHECK(sem_post(&close_now) == 0);
  CHECK(sem_wait(&close_done) == 0);
}

static short polled(int fd, short events) {
  struct pollfd entry = {fd, events, 0};
  CHECK(poll(&entry, 1, 0) >= 0);
  return entry.revents;
}

static int sees_closed(enum kind kind, enum observer observer, int fd, int epoll) {
  char byte = 'x';
  struct epoll_event event;
  ssize_t moved;
  switch (observer) {
  case READ:
    moved = read(fd, &byte, 1);
    return kind == TERMINAL ? moved < 0 && errno == EIO : moved == 0;
  case WRITE:
    return write(fd, &byte, 1) < 0 && errno == EPIPE;
  case POLL_READER:
    return (polled(fd, POLLIN) & POLLHUP) != 0;
  case POLL_WRITER:
    return (polled(fd, POLLOUT) & POLLERR) != 0;
  default:
    return epoll_wait(epoll, &event, 1, 0) == 1 && (event.events & EPOLLHUP) != 0;
  }
}

static int round_misses(enum kind kind, enum closer closer, enum observer observer) {
  struct ends ends = open_ends(kind);
  int closes_reader = observer == WRITE || observer == POLL_WRITER;
  int kept = closes_reader ? ends.writer : ends.reader;
  int gone = closes_reader ? ends.reader : ends.writer;
  int epoll = -1;
  if (observer == EPOLL) {
    struct epoll_event interest = {.events = EPOLLIN};
    CHECK((epoll = epoll_create1(0)) >= 0);
    CHECK(epoll_ctl(epoll, EPOLL_CTL_ADD, kept, &interest) == 0);
  }
  close_end(gone, closer);
  int missed = !sees_closed(kind, observer, kept, epoll);
  if (closer == DUP2 || closer == DUP2_OTHER_THREAD) CHECK(close(gone) == 0);
  CHECK(close(kept) == 0);
  if (epoll >= 0) CHECK(close(epoll) == 0);
  return missed;
}

static void every_observer(enum kind kind, enum closer closer) {
  for (enum observer observer = 0; observer < OBSERVERS; observer++) {
    // Only the slave is closed here, and the master sees it. A slave whose master closed is not
    // checked: its write fails with EIO, not EPIPE.
    if (kind == TERMINAL && (observer == WRITE || observer == POLL_WRITER)) continue;
    int missed = 0;
    for (int round = 0; round < ROUNDS; round++) missed += round_misses(kind, closer, observer);
    printf("%s, %s, %s: %d missed\n", kind_names[kind], closer_names[closer],
           observer_names[observer], missed);
  }
}

static struct ends open_blocking_ends(enum kind kind) {
  int fds[2];
  if (kind == PIPE) {
    CHECK(pipe(fds) == 0);
    return (struct ends){fds[0], fds[1]};
  }
  int hold = open(FIFO, O_RDWR);
  CHECK(hold >= 0);
  CHECK((fds[0] = open(FIFO, O_RDONLY)) >= 0);
  CHECK((fds[1] = open(FIFO, O_WRONLY)) >= 0);
  CHECK(close(hold) == 0);
  return (struct ends){fds[0], fds[1]};
}

struct blocked {
  int fd;
  atomic_int tid;
  ssize_t moved;
};

static void *blocked_read(void *argument) {
  struct blocked *blocked = argument;
  char byte;
  atomic_store(&blocked->tid, gettid());
  ssize_t moved = read(blocked->fd, &byte, 1);
  CHECK(moved == 1 || moved == 0 || errno == EBADF);
  blocked->moved = moved;
  return NULL;
}

// A running read keeps its end: the close returns at once, later closes do not wait for that read
// either, and the end goes shortly after the read returns. Nothing a program can see tells that the
// read holds its end yet, so the close can come first. Then this returns 0, and the caller tries
// again. Meanwhile /dev/null has the freed number, so a late read reaches no other pipe.
static int closed_under_read(enum kind kind) {
  struct ends ends = open_blocking_ends(kind);
  struct blocked blocked = {.fd = ends.reader};
  pthread_t thread;
  CHECK(pthread_create(&thread, NULL, blocked_read, &blocked) == 0);
  wait_until_asleep(&blocked.tid);
  CHECK(close(ends.reader) == 0);
  CHECK(dup2(null_fd, ends.reader) == ends.reader);
  struct ends other = open_ends(kind);
  CHECK(close(other.writer) == 0);
  CHECK(close(other.reader) == 0);
  int held = write(ends.writer, "x", 1) == 1;
  CHECK(held || errno == EPIPE);
  CHECK(pthread_join(thread, NULL) == 0);
  CHECK(close(ends.reader) == 0);
  if (!held) {
    CHECK(blocked.moved <= 0);
    CHECK(close(ends.writer) == 0);
    return 0;
  }
  CHECK(blocked.moved == 1);
  // The kernel releases the end once it learns that the read returned, so a write may still be
  // accepted for a moment. On Linux the first one is refused.
  int refused = 0;
  for (int round = 0; round < SETTLE_ROUNDS && !refused; round++) {
    refused = write(ends.writer, "x", 1) < 0 && errno == EPIPE;
    if (!refused) usleep(SETTLE_US);
  }
  CHECK(close(ends.writer) == 0);
  printf("%s closed under a read: %s\n", kind_names[kind], refused ? "released after it" : "kept");
  return 1;
}

static void close_under_read(enum kind kind) {
  int tries = 1;
  while (!closed_under_read(kind)) CHECK(++tries <= MAX_TRIES);
}

static char large[LARGE_WRITE];

static void *blocked_write(void *argument) {
  struct blocked *blocked = argument;
  atomic_store(&blocked->tid, gettid());
  CHECK(write(blocked->fd, large, sizeof large) == sizeof large);
  return NULL;
}

// A write that goes in parts keeps its end too: the close returns while the write still waits for
// room, and the reader gets every byte before the end of the file.
static void close_under_write(enum kind kind) {
  struct ends ends = open_blocking_ends(kind);
  struct blocked blocked = {.fd = ends.writer};
  pthread_t thread;
  CHECK(pthread_create(&thread, NULL, blocked_write, &blocked) == 0);
  // Once the first part has arrived, the write holds its end.
  struct pollfd first = {.fd = ends.reader, .events = POLLIN};
  CHECK(poll(&first, 1, -1) == 1);
  CHECK(close(ends.writer) == 0);
  static char into[4096];
  ssize_t moved, total = 0;
  while ((moved = read(ends.reader, into, sizeof into)) > 0) total += moved;
  CHECK(moved == 0);
  CHECK(pthread_join(thread, NULL) == 0);
  CHECK(close(ends.reader) == 0);
  printf("%s closed under a large write: %s\n", kind_names[kind],
         total == LARGE_WRITE ? "every byte arrived" : "cut short");
}

int main(void) {
  setvbuf(stdout, NULL, _IOLBF, 256);
  signal(SIGPIPE, SIG_IGN);
  CHECK((null_fd = open("/dev/null", O_RDWR)) >= 0);
  unlink(FIFO);
  CHECK(mkfifo(FIFO, 0600) == 0);
  CHECK(sem_init(&close_now, 0, 0) == 0);
  CHECK(sem_init(&close_done, 0, 0) == 0);
  pthread_t thread;
  CHECK(pthread_create(&thread, NULL, closer_thread, NULL) == 0);
  for (enum kind kind = 0; kind < KINDS; kind++)
    for (enum closer closer = 0; closer < CLOSERS; closer++) every_observer(kind, closer);
  handed.fd = -1;
  CHECK(sem_post(&close_now) == 0);
  CHECK(pthread_join(thread, NULL) == 0);
  close_under_read(PIPE);
  close_under_read(FIFO_ENDS);
  close_under_write(PIPE);
  close_under_write(FIFO_ENDS);
  CHECK(unlink(FIFO) == 0);
  return 0;
}

// After an EPOLLET event a program may read until a read comes back short and then wait again, as
// epoll(7) allows. Every byte has to reach such a reader: from a pipe and a FIFO, also once a second
// process held the read end or it was opened again, and with reads larger than the pipe.
// The same program runs on Linux; both print pipe-short-reads.expected.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHECK(expression)                                                        \
  do {                                                                           \
    if (!(expression)) {                                                         \
      printf("line %d: %s failed: errno %d\n", __LINE__, #expression, errno);    \
      exit(1);                                                                   \
    }                                                                            \
  } while (0)

enum { EVENT_LIMIT_MS = 5000, PIPE_BYTES = 65536, ROUNDS = 100, STREAM_BYTES = 300000 };

struct watch {
  int fd;
  int queue;
};

struct stream {
  int fd;
  int largest;
};

static char *self;
static char bytes[4 * PIPE_BYTES];

static pid_t spawn_self(const char *task, int fd, int ready) {
  char first[16], second[16];
  pid_t child;
  snprintf(first, sizeof first, "%d", fd);
  snprintf(second, sizeof second, "%d", ready);
  CHECK(posix_spawn(&child, self, NULL, NULL, (char *[]){self, (char *)task, first, second, NULL},
                    (char *[]){NULL}) == 0);
  return child;
}

static int join_child(pid_t child) {
  int status;
  CHECK(waitpid(child, &status, 0) == child && WIFEXITED(status));
  return WEXITSTATUS(status);
}

static struct watch watch_end(int fd) {
  struct watch watch = {fd, epoll_create1(EPOLL_CLOEXEC)};
  struct epoll_event event = {.events = EPOLLIN | EPOLLET};
  CHECK(watch.queue >= 0 && epoll_ctl(watch.queue, EPOLL_CTL_ADD, fd, &event) == 0);
  return watch;
}

// Read until a read comes back short. Returns the bytes it got.
static int read_until_short(int fd, int size) {
  int got = 0;
  for (;;) {
    ssize_t count = read(fd, bytes, size);
    CHECK(count > 0 || (count < 0 && errno == EAGAIN));
    if (count > 0) got += (int)count;
    if (count < size) return got;
  }
}

// Read `total` bytes, `size` at a time. The last read came back short, so only an event starts one.
static int drain(struct watch watch, int size, int total) {
  for (int got = 0; got < total;) {
    struct epoll_event event;
    int events = epoll_wait(watch.queue, &event, 1, EVENT_LIMIT_MS);
    CHECK(events >= 0);
    if (events == 0) {
      int left;
      CHECK(ioctl(watch.fd, FIONREAD, &left) == 0);
      printf("no event with %d bytes in the pipe, after %d of %d\n", left, got, total);
      return 1;
    }
    CHECK(event.events & EPOLLIN);
    got += read_until_short(watch.fd, size);
  }
  return 0;
}

static void open_pipe(int ends[2], int shared) {
  CHECK(pipe(ends) == 0 && fcntl(ends[0], F_SETFL, O_NONBLOCK) == 0);
  // A child held this end too, so from now on more than one process has.
  if (shared) CHECK(join_child(spawn_self("hold", ends[0], -1)) == 0);
}

static void open_fifo(int ends[2], int reopened) {
  // Relative: every run has a directory of its own.
  const char *path = "pipe-short-reads.fifo";
  CHECK(mkfifo(path, 0600) == 0);
  CHECK((ends[0] = open(path, O_RDONLY | O_NONBLOCK)) >= 0);
  CHECK((ends[1] = open(path, O_WRONLY)) >= 0);
  if (reopened)
    CHECK(close(ends[0]) == 0 && (ends[0] = open(path, O_RDONLY | O_NONBLOCK)) >= 0);
  CHECK(unlink(path) == 0);
}

static void close_ends(struct watch watch, const int ends[2]) {
  CHECK(close(watch.queue) == 0 && close(ends[0]) == 0 && close(ends[1]) == 0);
}

// The reader finds the pipe empty first, and the first byte reaches it before the others arrive. The
// sleeps only make that likely: pipe-short-read-events.test.ts covers it in a fixed order.
static void small_writes(int writer) {
  for (int round = 0; round < ROUNDS; round++) {
    if (round < 2) usleep(50000);
    CHECK(write(writer, bytes, 1) == 1);
  }
}

// Fill the pipe from two processes. Returns the bytes it holds then.
static int fill(const int ends[2]) {
  int held, writer = ends[1];
  CHECK(fcntl(writer, F_SETFL, O_NONBLOCK) == 0);
  while (write(writer, bytes, PIPE_BYTES) > 0) continue;
  CHECK(errno == EAGAIN && join_child(spawn_self("fill", writer, -1)) == 0);
  CHECK(ioctl(ends[0], FIONREAD, &held) == 0 && held > 0);
  return held;
}

static void *write_stream(void *argument) {
  const struct stream *stream = argument;
  for (int left = STREAM_BYTES, size = 1; left > 0; left -= size) {
    size = size * 7 % stream->largest + 1;
    if (size > left) size = left;
    CHECK(write(stream->fd, bytes, size) == size);
  }
  return NULL;
}

static void one_reader(const char *name, void (*open_ends)(int[2], int), int shared) {
  int ends[2];
  pthread_t writer;
  open_ends(ends, shared);
  struct watch watch = watch_end(ends[0]);
  CHECK(read_until_short(ends[0], 4096) == 0);
  small_writes(ends[1]);
  int lost = drain(watch, 4096, ROUNDS);
  int held = fill(ends);
#ifdef __wasi__
  // Each process has its own 64 KiB of an anonymous pipe, so this is more than one read returns. All
  // writers of a FIFO share one such part, and a pipe on Linux can be smaller.
  if (open_ends == open_pipe) CHECK(held > PIPE_BYTES);
#endif
  lost += drain(watch, sizeof bytes, held);
  CHECK(fcntl(ends[1], F_SETFL, 0) == 0);
  static const int sizes[] = {512, PIPE_BYTES, sizeof bytes};
  for (int index = 0; index < 3 && !lost; index++) {
    struct stream stream = {ends[1], index ? 20000 : 300};
    CHECK(pthread_create(&writer, NULL, write_stream, &stream) == 0);
    lost += drain(watch, sizes[index], STREAM_BYTES);
    if (!lost) CHECK(pthread_join(writer, NULL) == 0);
  }
  printf("%s: %s\n", name, lost ? "stopped" : "every byte arrived");
  if (lost) exit(1);
  close_ends(watch, ends);
}

// The child watches and reads the end it inherited, while this process still holds it.
static void child_reader(void) {
  int ends[2], ready[2];
  CHECK(pipe(ready) == 0 && pipe(ends) == 0 && fcntl(ends[0], F_SETFL, O_NONBLOCK) == 0);
  CHECK(fcntl(ends[1], F_SETFD, FD_CLOEXEC) == 0);
  pid_t child = spawn_self("read", ends[0], ready[1]);
  CHECK(read(ready[0], bytes, 1) == 1);
  small_writes(ends[1]);
  CHECK(read(ready[0], bytes, 1) == 1);
  // With only the child left to read, a write fails once the child stopped.
  CHECK(close(ends[0]) == 0);
  struct stream stream = {ends[1], 300};
  write_stream(&stream);
  int status = join_child(child);
  printf("an end a child inherited: %s\n", status ? "stopped" : "every byte arrived");
  if (status) exit(1);
  CHECK(close(ends[1]) == 0 && close(ready[0]) == 0 && close(ready[1]) == 0);
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 256);
  self = argv[0];
  CHECK(signal(SIGPIPE, SIG_IGN) != SIG_ERR);
  if (argc > 3) {
    int fd = atoi(argv[2]);
    if (!strcmp(argv[1], "read")) {
      struct watch watch = watch_end(fd);
      CHECK(read_until_short(fd, 4096) == 0 && write(atoi(argv[3]), bytes, 1) == 1);
      // One event then covers all the small writes, unless this wakes early. The order is fixed in
      // pipe-short-read-events.test.ts.
      usleep(300000);
      int lost = drain(watch, 4096, ROUNDS);
      CHECK(write(atoi(argv[3]), bytes, 1) == 1);
      return lost || drain(watch, 4096, STREAM_BYTES);
    }
    if (!strcmp(argv[1], "fill"))
      while (write(fd, bytes, PIPE_BYTES) > 0) continue;
    return 0;
  }
  one_reader("a pipe", open_pipe, 0);
  one_reader("a pipe two processes held", open_pipe, 1);
  one_reader("a FIFO", open_fifo, 0);
  one_reader("a FIFO read end opened again", open_fifo, 1);
  child_reader();
  return 0;
}

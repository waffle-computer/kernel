// A FIFO's reader leaves a full pipe unread, another reader opens, the writer fills the pipe again
// and closes. The new reader gets every byte in order, then the end of the file, and no read beside
// the hangup is short while more bytes are left.
// The same program runs on Linux; both print libc-fifo-reopen.expected. How many bytes fit differs,
// because the relay takes the first reader's bytes back, so the output names none.
#include <fcntl.h>
#include <poll.h>
#include <sys/stat.h>
#include <time.h>
#include "libc-fixture.h"

enum { PIPE_BYTES = 65536, PERIOD = 251, REFILL_MS = 500, HANG_SECONDS = 60 };

static unsigned char buffer[PIPE_BYTES];
static const char *const path = "fifo-reopen";
static long sent;
static long received;

static int open_end(int mode) {
  int fd = open(path, mode | O_NONBLOCK);
  check(fd >= 0, "open FIFO");
  return fd;
}

// Write numbered bytes until the pipe is full.
static void fill(int fd) {
  for (;;) {
    for (int at = 0; at < PIPE_BYTES; at++) buffer[at] = (sent + at) % PERIOD;
    ssize_t count = write(fd, buffer, sizeof buffer);
    if (count < 0) {
      check(errno == EAGAIN, "fill FIFO");
      return;
    }
    sent += count;
  }
}

static int wait_for(int fd, short events, int timeout) {
  struct pollfd entry = {fd, events, 0};
  check(poll(&entry, 1, timeout) >= 0, "poll FIFO");
  return entry.revents;
}

// Read to the end. Returns how many reads were short though bytes were left.
static int drain(int fd) {
  const time_t deadline = time(NULL) + HANG_SECONDS;
  int short_reads = 0;
  for (;;) {
    check(time(NULL) < deadline, "reach the end of the FIFO");
    wait_for(fd, POLLIN, HANG_SECONDS * 1000);
    ssize_t count = read(fd, buffer, sizeof buffer);
    if (count == 0) return short_reads;
    if (count < 0) {
      check(errno == EAGAIN, "read FIFO");
      continue;
    }
    for (int at = 0; at < count; at++)
      check(buffer[at] == (received + at) % PERIOD, "bytes in order");
    received += count;
    short_reads += count < (ssize_t)sizeof buffer && received < sent;
  }
}

static void run(const char *name, int reopened_first) {
  sent = received = 0;
  unlink(path);
  check(mkfifo(path, 0600) == 0, "make FIFO");
  int reader = open_end(O_RDONLY);
  int writer = open_end(O_WRONLY);
  if (reopened_first) {
    check(close(reader) == 0, "close first reader");
    reader = open_end(O_RDONLY);
  }
  check(read(reader, buffer, sizeof buffer) < 0 && errno == EAGAIN, "read empty FIFO");
  fill(writer);
  check(sent >= PIPE_BYTES, "fill the pipe");
  check(wait_for(reader, POLLIN, -1) & POLLIN, "bytes to leave unread");
  check(close(reader) == 0, "leave bytes unread");
  reader = open_end(O_RDONLY);
  // Linux keeps the pipe full. Waffle's relay took the bytes back, so there is room again.
  if (wait_for(writer, POLLOUT, REFILL_MS) & POLLOUT) fill(writer);
  check(close(writer) == 0, "close writer");
  int short_reads = drain(reader);
  say("%s: end of file, %ld bytes left, %d short reads beside the hangup\n", name, sent - received,
      short_reads);
  check(close(reader) == 0, "close reader");
  check(unlink(path) == 0, "remove FIFO");
}

int main(void) {
  run("first reader reopened", 1);
  run("first reader kept", 0);
  return 0;
}

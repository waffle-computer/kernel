// FIONREAD gives the unread bytes of a pipe or FIFO on both of its ends, and a terminal's on the
// side that reads them. The first thread, another thread and a child process all get the same count.
// Each line has the counts of the read end and the write end, or of the one that is still open. "all"
// is as many bytes as the pipe holds.
// The same program runs on Linux; both print pipe-unread-bytes.expected.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#include "pipe-bytes.h"

#define CHECK(expression)                                                        \
  do {                                                                           \
    if (!(expression)) {                                                         \
      printf("line %d: %s failed: errno %d\n", __LINE__, #expression, errno);    \
      exit(1);                                                                   \
    }                                                                            \
  } while (0)

enum { CLOSED = -1, ARRIVAL_CHECKS = 10000 };

struct ends {
  int read;
  int write;
  // Let a child process ask as well. It holds both ends while it does.
  bool child;
};

static char *self;
static char bytes[PIPE_BYTES];

static int unread(int fd) {
  int count = -1;
  CHECK(ioctl(fd, FIONREAD, &count) == 0);
  return count;
}

// Linux hands a terminal's bytes to the other side from a work queue, after the write returned.
static void arrive(const struct ends *ends, int count) {
  for (int i = 0; i < ARRIVAL_CHECKS && unread(ends->read) != count; i++) usleep(1000);
}

static void show_end(int fd) {
  if (fd == CLOSED) return;
  int count = unread(fd);
  if (count > 0 && count == pipe_bytes(fd)) printf(" all");
  else printf(" %d", count);
}

static void show(const char *asker, const struct ends *ends) {
  printf("%s", asker);
  show_end(ends->read);
  show_end(ends->write);
}

static void *show_from_thread(void *ends) {
  show(", thread", ends);
  return NULL;
}

static void show_from_child(const struct ends *ends) {
  char read_end[16], write_end[16];
  int status;
  pid_t pid;
  snprintf(read_end, sizeof read_end, "%d", ends->read);
  snprintf(write_end, sizeof write_end, "%d", ends->write);
  char *arguments[] = {self, read_end, write_end, NULL};
  char *environment[] = {NULL};
  fflush(stdout);
  CHECK(posix_spawn(&pid, self, NULL, NULL, arguments, environment) == 0);
  CHECK(waitpid(pid, &status, 0) == pid);
  CHECK(status == 0);
}

static void ask(const char *step, struct ends *ends) {
  pthread_t thread;
  printf("  %s: ", step);
  show("main", ends);
  CHECK(pthread_create(&thread, NULL, show_from_thread, ends) == 0);
  CHECK(pthread_join(thread, NULL) == 0);
  if (ends->child) show_from_child(ends);
  printf("\n");
}

static void put(const struct ends *ends, int count) {
  CHECK(write(ends->write, bytes, count) == count);
}

static void take(const struct ends *ends, int count) {
  CHECK(read(ends->read, bytes, count) == count);
}

static void write_and_read(struct ends *ends) {
  ask("empty", ends);
  put(ends, 5);
  ask("5 written", ends);
  take(ends, 2);
  ask("2 read", ends);
  put(ends, 4);
  ask("4 more written", ends);
  take(ends, 7);
  ask("all read", ends);
}

static void fill(struct ends *ends) {
  const int capacity = checked_pipe_bytes(ends->write);
  put(ends, capacity);
  ask("full", ends);
  for (int left = capacity; left > 0;) {
    ssize_t got = read(ends->read, bytes, left);
    CHECK(got > 0);
    left -= got;
  }
  ask("all read", ends);
}

static void close_end(int *fd) {
  CHECK(close(*fd) == 0);
  *fd = CLOSED;
}

static struct ends open_pipe(bool child) {
  int fds[2];
  CHECK(pipe(fds) == 0);
  return (struct ends){fds[0], fds[1], child};
}

// With `again`, the read end is closed and opened again, so another reader gets the bytes.
static struct ends open_fifo(const char *path, bool again) {
  struct ends ends = {.child = true};
  CHECK((ends.read = open(path, O_RDONLY | O_NONBLOCK)) >= 0);
  CHECK((ends.write = open(path, O_WRONLY)) >= 0);
  if (again) {
    close_end(&ends.read);
    CHECK((ends.read = open(path, O_RDONLY)) >= 0);
  }
  CHECK(fcntl(ends.read, F_SETFL, 0) == 0);
  return ends;
}

static void exercise(const char *name, struct ends ends, struct ends other) {
  printf("%s\n", name);
  write_and_read(&ends);
  fill(&ends);
  put(&ends, 5);
  close_end(&ends.write);
  ask("5 written, then the write end closed", &ends);
  take(&ends, 5);
  ask("all read", &ends);
  close_end(&ends.read);

  put(&other, 5);
  close_end(&other.read);
  ask("5 written, then the read end closed", &other);
  close_end(&other.write);
}

static void exercise_both_ways(const char *path) {
  int fd = open(path, O_RDWR);
  CHECK(fd >= 0);
  struct ends ends = {fd, fd, true};
  printf("FIFO opened to read and write\n");
  write_and_read(&ends);
  fill(&ends);
  close(fd);
}

static void exercise_terminal(bool canonical) {
  struct termios mode;
  int master = posix_openpt(O_RDWR | O_NOCTTY);
  CHECK(master >= 0 && grantpt(master) == 0 && unlockpt(master) == 0);
  int slave = open(ptsname(master), O_RDWR | O_NOCTTY);
  CHECK(slave >= 0 && tcgetattr(slave, &mode) == 0);
  cfmakeraw(&mode);
  if (canonical) mode.c_lflag |= ICANON;
  CHECK(tcsetattr(slave, TCSANOW, &mode) == 0);
  struct ends input = {slave, master, true}, output = {master, slave, true};

  printf("%s terminal, input\n", canonical ? "canonical" : "raw");
  ask("empty", &input);
  CHECK(write(master, "one\ntwo", 7) == 7);
  arrive(&input, canonical ? 4 : 7);
  ask("a line and a half written", &input);
  CHECK(write(master, "\n", 1) == 1);
  arrive(&input, 8);
  ask("the second line ended", &input);
  take(&input, 4);
  ask("4 read", &input);
  take(&input, 4);
  printf("%s terminal, output\n", canonical ? "canonical" : "raw");
  put(&output, 5);
  arrive(&output, 5);
  ask("5 written", &output);
  take(&output, 5);
  ask("all read", &output);
  close(slave);
  close(master);
}

int main(int argc, char **argv) {
  self = argv[0];
  if (argc > 1) {
    struct ends ends = {atoi(argv[1]), atoi(argv[2]), false};
    show(", child", &ends);
    return 0;
  }
  const char *path = "pipe-unread-bytes.fifo";
  unlink(path);
  CHECK(mkfifo(path, 0600) == 0);
  exercise("pipe", open_pipe(false), open_pipe(false));
  exercise("pipe shared with children", open_pipe(true), open_pipe(true));
  struct ends fifo = open_fifo(path, false);
  const char *second = "pipe-unread-bytes-2.fifo";
  unlink(second);
  CHECK(mkfifo(second, 0600) == 0);
  exercise("FIFO", fifo, open_fifo(second, false));
  exercise("FIFO with its read end opened again", open_fifo(path, true), open_fifo(second, true));
  exercise_both_ways(path);
  exercise_terminal(false);
  exercise_terminal(true);
  CHECK(unlink(path) == 0 && unlink(second) == 0);
  return 0;
}

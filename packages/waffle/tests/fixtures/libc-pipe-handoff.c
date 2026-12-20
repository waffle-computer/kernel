// Compare the same pipe handoffs on Linux and Waffle. The shell starts two stages
// with dup2, closes both copies and waits for the children to finish.
#define _GNU_SOURCE
#include <fcntl.h>
#include <poll.h>
#include <spawn.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <time.h>
#include "libc-fixture.h"

extern char **environ;
enum { BLOCK = 16384, STREAM = 2 * 1024 * 1024 + 5 };
static unsigned char buffer[BLOCK];
static const char message[] = "hello";

static pid_t start(char *path, char *role, int fd, int target) {
  posix_spawn_file_actions_t actions;
  check(posix_spawn_file_actions_init(&actions) == 0, "file actions");
  if (fd >= 0)
    check(posix_spawn_file_actions_adddup2(&actions, fd, target) == 0, "dup2");
  pid_t pid;
  char *args[] = {path, role, NULL};
  check(posix_spawn(&pid, path, &actions, NULL, args, environ) == 0, "spawn");
  check(posix_spawn_file_actions_destroy(&actions) == 0, "destroy actions");
  return pid;
}

static void join(pid_t pid) {
  int status;
  check(waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0,
        "child exit");
}

static void send_message(int fd) {
  check(write(fd, message, sizeof message - 1) == sizeof message - 1, "write hello");
}

static void readable(int fd, int count) {
  int available;
  check(ioctl(fd, FIONREAD, &available) == 0 && available == count, "unread bytes");
  struct pollfd entry = {fd, POLLIN, 0};
  check(poll(&entry, 1, 0) >= 0 && !!(entry.revents & POLLIN) == (count > 0), "poll");
}

enum source { DIRECT, CHILD, PARENT };

// With a writer still open, the final read must be nonblocking. Check every
// byte before attempting it, so a premature EAGAIN can never pass as a drain.
static void drain(char *self, enum source source, int closed, int nonblocking) {
  int ends[2];
  check(pipe(ends) == 0, "pipe");
  int in = ends[0], out = ends[1];
  if (source == CHILD)
    join(start(self, "hello", out, STDOUT_FILENO));
  if (source == PARENT)
    join(start(self, "inherit", -1, -1));
  if (source != CHILD)
    send_message(out);
  readable(in, 5);
  if (closed)
    check(close(out) == 0, "close last writer");
  if (nonblocking)
    check(fcntl(in, F_SETFL, O_NONBLOCK) == 0, "nonblocking");
  check(read(in, buffer, 2) == 2 && !memcmp(buffer, "he", 2), "prefix");
  readable(in, 3);
  check(read(in, buffer, sizeof buffer) == 3 && !memcmp(buffer, "llo", 3), "suffix");
  readable(in, 0);
  if (!closed) {
    check(fcntl(in, F_SETFL, O_NONBLOCK) == 0, "nonblocking after drain");
    check(read(in, buffer, 1) == -1 && errno == EAGAIN, "empty with writer");
    check(close(out) == 0, "close writer");
  }
  check(read(in, buffer, 1) == 0, "EOF");
  check(close(in) == 0, "close reader");
}

// A prime period detects a skipped or repeated power-of-two buffer.
static unsigned char pattern(int at) {
  return at % 251;
}

static void fill_block(int at, int size) {
  for (int i = 0; i < size; ++i)
    buffer[i] = pattern(at + i);
}

static void verify_block(int at, int size) {
  for (int i = 0; i < size; ++i)
    check(buffer[i] == pattern(at + i), "pipeline order");
}

static void transfer(int writing) {
  for (int at = 0; at < STREAM;) {
    int size = STREAM - at < BLOCK ? STREAM - at : BLOCK;
    if (writing)
      fill_block(at, size);
    ssize_t moved = writing ? write(STDOUT_FILENO, buffer, size) : read(STDIN_FILENO, buffer, size);
    check(moved > 0, "pipeline transfer");
    if (!writing)
      verify_block(at, moved);
    at += moved;
  }
  if (!writing)
    check(read(STDIN_FILENO, buffer, 1) == 0, "pipeline EOF");
}

static void pipeline(char *producer, char *consumer) {
  int ends[2];
  check(pipe2(ends, O_CLOEXEC) == 0, "pipeline");
  pid_t left = start(producer, "produce", ends[1], STDOUT_FILENO);
  check(close(ends[1]) == 0, "shell writer");
  pid_t right = start(consumer, "consume", ends[0], STDIN_FILENO);
  check(close(ends[0]) == 0, "shell reader");
  join(left);
  join(right);
}

static long long now(void) {
  struct timespec t;
  check(clock_gettime(CLOCK_MONOTONIC, &t) == 0, "clock");
  return t.tv_sec * 1000000000LL + t.tv_nsec;
}

int main(int argc, char **argv) {
  char *self = argv[0];
  if (argc == 5 && !strcmp(argv[1], "benchmark")) {
    int runs = atoi(argv[2]);
    pipeline(argv[3], argv[4]);
    for (int i = 0; i < runs; ++i) {
      long long start_ns = now();
      pipeline(argv[3], argv[4]);
      say("%d %lld\n", STREAM, now() - start_ns);
    }
    return 0;
  }
  if (argc == 2) {
    if (!strcmp(argv[1], "hello"))
      send_message(STDOUT_FILENO);
    else if (!strcmp(argv[1], "produce"))
      transfer(1);
    else if (!strcmp(argv[1], "consume"))
      transfer(0);
    else
      check(!strcmp(argv[1], "inherit"), "role");
    return 0;
  }
  for (int closed = 0; closed <= 1; ++closed) {
    drain(self, DIRECT, closed, 1);
    drain(self, CHILD, closed, 0);
    drain(self, PARENT, closed, 0);
    drain(self, CHILD, closed, 1);
    drain(self, PARENT, closed, 1);
  }
  say("one reader and inherited readers drained hello in order, open and closed\n");
  pipeline(self, self);
  say("shell pipeline verified %d bytes and EOF\n", STREAM);
  return 0;
}

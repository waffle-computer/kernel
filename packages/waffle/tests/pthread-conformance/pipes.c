// One program opens more pipes over its life than a memory budget holds at once.
#include "fixture.h"
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <sys/epoll.h>
#include <sys/wait.h>

// A budgeted program's quota holds 251 default pipes.
enum { total = 600, many = 1000, crowd = 200, batch = 8, rounds = 40, settled = 20 };
static char *self;

static void open_pipe(int ends[2]) { REQUIRE(pipe(ends) == 0); }
static void close_pipe(int ends[2]) { REQUIRE(close(ends[0]) == 0 && close(ends[1]) == 0); }

static void expect_empty(int reader) {
  char byte;
  int flags = fcntl(reader, F_GETFL);
  REQUIRE(fcntl(reader, F_SETFL, flags | O_NONBLOCK) == 0);
  REQUIRE(read(reader, &byte, 1) == -1 && errno == EAGAIN);
  REQUIRE(fcntl(reader, F_SETFL, flags) == 0);
  struct pollfd poller = {reader, POLLIN, 0};
  REQUIRE(poll(&poller, 1, 0) == 0);
}

static void carry(int ends[2], char sent) {
  char byte = 0;
  REQUIRE(write(ends[1], &sent, 1) == 1);
  REQUIRE(read(ends[0], &byte, 1) == 1 && byte == sent);
}

static void loop(int count) {
  for (int i = 0; i < count; i++) {
    int ends[2];
    open_pipe(ends);
    carry(ends, (char)i);
    close_pipe(ends);
  }
}

static void at_once(void) {
  static int ends[crowd][2];
  for (int done = 0; done < total; done += crowd) {
    for (int i = 0; i < crowd; i++) open_pipe(ends[i]);
    for (int i = 0; i < crowd; i++) carry(ends[i], (char)i);
    for (int i = 0; i < crowd; i++) close_pipe(ends[i]);
  }
}

// Bytes nobody read, and a full pipe, must not reach the next one.
static void leftover(void) {
  static char data[4096];
  memset(data, 'o', sizeof data);
  for (int i = 0; i < total; i++) {
    int ends[2];
    open_pipe(ends);
    expect_empty(ends[0]);
    int writes = i % 2 ? 1 : 16; // Linux's default pipe holds 16 pages.
    for (int n = 0; n < writes; n++) REQUIRE(write(ends[1], data, sizeof data) == sizeof data);
    REQUIRE(read(ends[0], data, 10) == 10);
    close_pipe(ends);
  }
}

static void watched(void) {
  int set = epoll_create1(0);
  REQUIRE(set >= 0);
  for (int i = 0; i < total; i++) {
    int ends[2];
    struct epoll_event event = {.events = EPOLLIN, .data.fd = i};
    REQUIRE(i == 0 || epoll_wait(set, &event, 1, 0) == 0);
    open_pipe(ends);
    event = (struct epoll_event){.events = EPOLLIN, .data.fd = i};
    REQUIRE(epoll_ctl(set, EPOLL_CTL_ADD, ends[0], &event) == 0);
    REQUIRE(epoll_wait(set, &event, 1, 0) == 0);
    REQUIRE(write(ends[1], "x", 1) == 1);
    REQUIRE(epoll_wait(set, &event, 1, -1) == 1 && event.data.fd == i);
    close_pipe(ends);
  }
}

static pid_t child(const char *mode, int end, int other) {
  char ends[2][16];
  snprintf(ends[0], sizeof ends[0], "%d", end);
  snprintf(ends[1], sizeof ends[1], "%d", other);
  char *args[] = {self, (char *)mode, ends[0], ends[1], NULL}, *env[] = {NULL};
  pid_t pid;
  REQUIRE(posix_spawn(&pid, self, NULL, NULL, args, env) == 0);
  return pid;
}

static void children(void) {
  for (int round = 0; round < rounds; round++) {
    int ends[batch][2];
    for (int i = 0; i < batch; i++) open_pipe(ends[i]);
    int *chosen = ends[round % batch];
    pid_t pid = child("writer", chosen[1], chosen[0]);
    for (int i = 0; i < batch; i++) REQUIRE(close(ends[i][1]) == 0);
    char text[16] = {0};
    int length = 0, got;
    while ((got = read(chosen[0], text + length, sizeof text - length)) > 0) length += got;
    REQUIRE(got == 0 && length == 5 && !memcmp(text, "hello", 5));
    for (int i = 0; i < batch; i++) REQUIRE(close(ends[i][0]) == 0);
    int status;
    REQUIRE(waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0);
  }
}

// Kill a child while it reads from, or writes to, a pipe whose other ends are already closed.
static void killed(void) {
  for (int round = 0; round < rounds; round++) {
    int ends[batch][2];
    for (int i = 0; i < batch; i++) open_pipe(ends[i]);
    pid_t pid = child(round % 2 ? "busy-write" : "busy-read", ends[0][0], ends[0][1]);
    char data[64];
    if (round % 2) REQUIRE(read(ends[0][0], data, sizeof data) > 0);
    else REQUIRE(write(ends[0][1], data, sizeof data) == sizeof data);
    for (int i = 0; i < batch; i++) close_pipe(ends[i]);
    if (round >= settled) usleep(1000);
    REQUIRE(kill(pid, SIGKILL) == 0);
    int status;
    REQUIRE(waitpid(pid, &status, 0) == pid && WIFSIGNALED(status));
  }
}

static int work[2], answers[2];
static void *answer(void *unused) {
  int reader;
  while (read(work[0], &reader, sizeof reader) == sizeof reader) {
    char byte;
    REQUIRE(read(reader, &byte, 1) == 1);
    REQUIRE(write(answers[1], &byte, 1) == 1);
  }
  return unused;
}

// A thread sleeps in read() on the new pipe while older ones close and wake every sleeper.
static void blocked(void) {
  open_pipe(work);
  open_pipe(answers);
  pthread_t thread = start(answer, NULL);
  for (int round = 0; round < total / batch; round++) {
    int old[batch][2], ends[2];
    for (int i = 0; i < batch; i++) open_pipe(old[i]);
    open_pipe(ends);
    REQUIRE(write(work[1], &ends[0], sizeof ends[0]) == sizeof ends[0]);
    for (int i = 0; i < batch; i++) {
      carry(old[i], 'a');
      close_pipe(old[i]);
    }
    char sent = (char)('a' + round % 26), byte = 0;
    REQUIRE(write(ends[1], &sent, 1) == 1);
    REQUIRE(read(answers[0], &byte, 1) == 1 && byte == sent);
    close_pipe(ends);
  }
  REQUIRE(close(work[1]) == 0);
  join(thread);
}

int main(int argc, char **argv) {
  REQUIRE(argc >= 2);
  self = argv[0];
  const char *mode = argv[1];
  if (argc == 4) {
    static char data[32768];
    int end = atoi(argv[2]), other = atoi(argv[3]);
    if (!strcmp(mode, "writer")) {
      REQUIRE(close(other) == 0);
      return write(end, "hello", 5) != 5;
    }
    // Both ends stay open here, so the child is always inside a transfer when it dies. A write into
    // a nearly full pipe may take only part of the data.
    int reads = !strcmp(mode, "busy-read");
    for (;;) {
      REQUIRE(write(other, data, sizeof data) > 0);
      REQUIRE(!reads || read(end, data, sizeof data) > 0);
    }
  }
  if (!strcmp(mode, "loop")) loop(total);
  // The test keeps the page busy, so it returns closed pipes late and the program has to wait.
  else if (!strcmp(mode, "busy-page")) loop(many);
  else if (!strcmp(mode, "at-once")) at_once();
  else if (!strcmp(mode, "leftover")) leftover();
  else if (!strcmp(mode, "watched")) watched();
  else if (!strcmp(mode, "children")) children();
  else if (!strcmp(mode, "killed")) killed();
  else REQUIRE(!strcmp(mode, "blocked")), blocked();
  say("%s\n", mode);
  return 0;
}

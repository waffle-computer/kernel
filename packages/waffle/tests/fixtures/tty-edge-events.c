// An EPOLLET watch on either side of a terminal gets an event whenever bytes arrive, also when a
// blocked write refills the room a read just made, and none from a read alone.
// The same program runs on Linux; both print tty-edge-events.expected.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <spawn.h>
#include <stdio.h>
#include <sys/wait.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>

#define CHECK(expression)                                                        \
  do {                                                                           \
    if (!(expression)) {                                                         \
      printf("line %d: %s failed: errno %d\n", __LINE__, #expression, errno);    \
      exit(1);                                                                   \
    }                                                                            \
  } while (0)

enum { EVENT_LIMIT_MS = 5000, QUIET_MS = 100, STREAM_BYTES = 1000000, LARGE_READ = 200000 };

struct terminal {
  const char *name;
  int reader;
  int writer;
  int queue;
};

struct stream {
  int fd;
  int largest;
};

static char input[LARGE_READ];
static char output[LARGE_READ];

static struct terminal open_terminal(const char *name, int master_reads, int canonical) {
  struct termios settings;
  int master = posix_openpt(O_RDWR | O_NOCTTY);
  CHECK(master >= 0 && grantpt(master) == 0 && unlockpt(master) == 0);
  int slave = open(ptsname(master), O_RDWR | O_NOCTTY);
  CHECK(slave >= 0 && tcgetattr(slave, &settings) == 0);
  cfmakeraw(&settings);
  if (canonical) settings.c_lflag |= ICANON;
  CHECK(tcsetattr(slave, TCSANOW, &settings) == 0);
  struct terminal terminal = {name, master_reads ? master : slave, master_reads ? slave : master,
                              epoll_create1(EPOLL_CLOEXEC)};
  struct epoll_event event = {.events = EPOLLIN | EPOLLET};
  CHECK(fcntl(terminal.reader, F_SETFL, O_NONBLOCK) == 0 && terminal.queue >= 0);
  CHECK(epoll_ctl(terminal.queue, EPOLL_CTL_ADD, terminal.reader, &event) == 0);
  return terminal;
}

static void close_terminal(const struct terminal *terminal) {
  CHECK(close(terminal->queue) == 0);
  CHECK(close(terminal->reader) == 0 && close(terminal->writer) == 0);
}

static int wait_event(const struct terminal *terminal, int timeout_ms) {
  struct epoll_event event;
  return epoll_wait(terminal->queue, &event, 1, timeout_ms);
}

static int read_once(const struct terminal *terminal, int size) {
  ssize_t count = read(terminal->reader, input, size);
  CHECK(count >= 0 || errno == EAGAIN);
  return (int)count;
}

// Wait until the terminal passed `count` bytes on, which Linux does on another thread.
static void wait_for_bytes(const struct terminal *terminal, int count) {
  for (int tries = 0; tries < 5000; tries++) {
    int ready;
    CHECK(ioctl(terminal->reader, FIONREAD, &ready) == 0);
    if (ready >= count) return;
    usleep(1000);
  }
  CHECK(!"the bytes arrived");
}

static void send(const struct terminal *terminal, const char *text, int ready) {
  CHECK(write(terminal->writer, text, strlen(text)) == (ssize_t)strlen(text));
  wait_for_bytes(terminal, ready);
}

// Print what each step of a small exchange reports.
static void small_steps(const struct terminal *terminal) {
  const char *name = terminal->name;
  printf("%s: nothing written, %d events\n", name, wait_event(terminal, QUIET_MS));
  send(terminal, "hello", 5);
  printf("%s: 5 bytes, %d events, ", name, wait_event(terminal, EVENT_LIMIT_MS));
  printf("then %d\n", wait_event(terminal, QUIET_MS));
  printf("%s: read %d of 5, ", name, read_once(terminal, 3));
  printf("%d events\n", wait_event(terminal, QUIET_MS));
  send(terminal, "abc", 5);
  printf("%s: 3 more bytes, %d events\n", name, wait_event(terminal, EVENT_LIMIT_MS));
  printf("%s: read all %d, ", name, read_once(terminal, LARGE_READ));
  printf("%d events, ", wait_event(terminal, QUIET_MS));
  printf("read %d, ", read_once(terminal, LARGE_READ));
  printf("%d events\n", wait_event(terminal, QUIET_MS));
  send(terminal, "defg", 4);
  printf("%s: 4 bytes, read %d before waiting, ", name, read_once(terminal, LARGE_READ));
  printf("%d events\n", wait_event(terminal, QUIET_MS));
}

static void lines(void) {
  struct terminal terminal = open_terminal("lines", 0, 1);
  CHECK(write(terminal.writer, "half", 4) == 4);
  printf("lines: half a line, %d events\n", wait_event(&terminal, QUIET_MS));
  CHECK(write(terminal.writer, "\n", 1) == 1);
  printf("lines: the rest, %d events, ", wait_event(&terminal, EVENT_LIMIT_MS));
  printf("read %d\n", read_once(&terminal, 64));
  CHECK(write(terminal.writer, "one\ntwo\n", 8) == 8);
  printf("lines: two lines, %d events, ", wait_event(&terminal, EVENT_LIMIT_MS));
  usleep(QUIET_MS * 1000);
  while (wait_event(&terminal, 0)) continue;
  printf("read %d, ", read_once(&terminal, 64));
  printf("%d events, ", wait_event(&terminal, QUIET_MS));
  printf("read %d\n", read_once(&terminal, 64));
  CHECK(write(terminal.writer, "three\n", 6) == 6);
  CHECK(wait_event(&terminal, EVENT_LIMIT_MS) == 1);
  CHECK(write(terminal.writer, "\x04", 1) == 1);
  printf("lines: an end of file behind a line, %d events, ", wait_event(&terminal, EVENT_LIMIT_MS));
  printf("read %d, ", read_once(&terminal, 64));
  printf("read %d\n", read_once(&terminal, 64));
  close_terminal(&terminal);
}

static void *write_stream(void *argument) {
  const struct stream *stream = argument;
  for (int left = STREAM_BYTES, size = 1; left > 0; left -= size) {
    size = size * 7 % stream->largest + 1;
    if (size > left) size = left;
    for (int done = 0; done < size;) {
      ssize_t count = write(stream->fd, output, size - done);
      CHECK(count > 0);
      done += (int)count;
    }
  }
  return NULL;
}

// After an event the reader reads until a read comes back short, and then waits again.
static void stream(const struct terminal *terminal, int largest, int size) {
  pthread_t writer;
  struct stream stream = {terminal->writer, largest};
  int got = 0;
  CHECK(pthread_create(&writer, NULL, write_stream, &stream) == 0);
  while (got < STREAM_BYTES) {
    if (wait_event(terminal, EVENT_LIMIT_MS) == 0) {
      int left;
      CHECK(ioctl(terminal->reader, FIONREAD, &left) == 0);
      printf("%s: no event with %d bytes to read\n", terminal->name, left);
      exit(1);
    }
    for (int count = size; count == size;) {
      count = read_once(terminal, size);
      if (count > 0) got += count;
    }
  }
  CHECK(pthread_join(writer, NULL) == 0);
  printf("%s: writes up to %d, reads of %d: every byte arrived\n", terminal->name, largest, size);
}

static void check_edge(const struct terminal *terminal, int expected) {
  CHECK(wait_event(terminal, 0) == expected);
  CHECK(wait_event(terminal, 0) == 0);
}

static void output_edges(void) {
  struct terminal t = open_terminal("slave", 0, 0);
  struct termios settings;
  CHECK(tcgetattr(t.reader, &settings) == 0);
  const unsigned masks[] = {EPOLLOUT, EPOLLIN | EPOLLOUT};
  const int actions[] = {TCSANOW, TCSADRAIN, TCSAFLUSH};
  for (size_t i = 0; i < sizeof masks / sizeof masks[0]; i++) {
    struct epoll_event event = {.events = masks[i] | EPOLLET};
    CHECK(epoll_ctl(t.queue, EPOLL_CTL_MOD, t.reader, &event) == 0);
    check_edge(&t, 1);
    for (size_t j = 0; j < sizeof actions / sizeof actions[0]; j++) {
      CHECK(tcsetattr(t.reader, actions[j], &settings) == 0);
      CHECK(epoll_wait(t.queue, &event, 1, 0) == 1 && event.events == EPOLLOUT);
      CHECK(wait_event(&t, 0) == 0);
    }
  }
  close_terminal(&t);
}

static void child_settings(char *path, int slave) {
  posix_spawn_file_actions_t actions;
  char *args[] = {path, "settings", NULL};
  pid_t child;
  int status;
  CHECK(posix_spawn_file_actions_init(&actions) == 0);
  CHECK(posix_spawn_file_actions_adddup2(&actions, slave, STDIN_FILENO) == 0);
  CHECK(posix_spawn(&child, path, &actions, NULL, args, environ) == 0);
  CHECK(posix_spawn_file_actions_destroy(&actions) == 0);
  CHECK(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0);
}

static void settings_edges(char *path, int master_reads) {
  struct terminal t = open_terminal(master_reads ? "master" : "slave", master_reads, 0);
  int slave = master_reads ? t.writer : t.reader;
  struct termios settings;
  CHECK(tcgetattr(slave, &settings) == 0);
  CHECK(tcsetattr(slave, TCSANOW, &settings) == 0);
  check_edge(&t, 0);
  send(&t, "abc", 3);
  CHECK(wait_event(&t, EVENT_LIMIT_MS) == 1);
  CHECK(tcsetattr(slave, TCSANOW, &settings) == 0);
  check_edge(&t, !master_reads);
  settings.c_lflag |= ICANON;
  CHECK(tcsetattr(slave, TCSANOW, &settings) == 0);
  check_edge(&t, !master_reads);
  settings.c_lflag &= ~ICANON;
  CHECK(tcsetattr(slave, TCSANOW, &settings) == 0);
  check_edge(&t, !master_reads);
  settings.c_cc[VMIN] = 4;
  CHECK(tcsetattr(slave, TCSANOW, &settings) == 0);
  check_edge(&t, 0);
  settings.c_cc[VMIN] = 1;
  CHECK(tcsetattr(slave, TCSANOW, &settings) == 0);
  check_edge(&t, !master_reads);
  child_settings(path, slave);
  check_edge(&t, !master_reads);
  if (!master_reads) {
    CHECK(tcsetattr(slave, TCSADRAIN, &settings) == 0);
    check_edge(&t, 1);
    CHECK(tcsetattr(slave, TCSAFLUSH, &settings) == 0);
    check_edge(&t, 0);
    CHECK(read_once(&t, 3) == -1);
  }
  close_terminal(&t);
}

int main(int argc, char **argv) {
  if (argc == 2) {
    struct termios settings;
    CHECK(tcgetattr(STDIN_FILENO, &settings) == 0);
    CHECK(tcsetattr(STDIN_FILENO, TCSANOW, &settings) == 0);
    return 0;
  }
  output_edges();
  settings_edges(argv[0], 0);
  settings_edges(argv[0], 1);
  puts("tcsetattr: readable and writable slave watches get another event");
  setvbuf(stdout, NULL, _IOLBF, 256);
  for (int master_reads = 0; master_reads < 2; master_reads++) {
    struct terminal terminal = open_terminal(master_reads ? "master" : "slave", master_reads, 0);
    small_steps(&terminal);
    stream(&terminal, 300, LARGE_READ);
    stream(&terminal, LARGE_READ, LARGE_READ);
    stream(&terminal, LARGE_READ, 4096);
    close_terminal(&terminal);
  }
  lines();
  return 0;
}

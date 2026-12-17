// SA_RESTART with two handled signals pending at once: on Linux only the first
// signal taken (the lowest, SIGUSR1) meets the interrupted call, so its
// SA_RESTART alone decides whether the call restarts. A mode names the call and
// the signal that carries SA_RESTART. The parent stops a child blocked in the
// call, sends both signals and continues it, so both are pending together.
// Each handler blocks the other, so the second runs after the first returns
// rather than inside it, and both run before the call resumes.
#define _GNU_SOURCE
#include "fixture.h"
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>

enum { ready_byte = 'r', data_byte = 'x', chunk = 4096 };
static int note_fd;
static const char *self;
static const char *mode;

static void note(int sig) {
  char byte = (char)sig;
  // Async-signal-safe; the parent waits for both bytes.
  if (write(note_fd, &byte, 1) != 1) _exit(92);
}

static void install(int sig, int flags) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = note;
  action.sa_flags = flags;
  sigemptyset(&action.sa_mask);
  sigaddset(&action.sa_mask, SIGUSR1);
  sigaddset(&action.sa_mask, SIGUSR2);
  REQUIRE(sigaction(sig, &action, NULL) == 0);
}

static int restarting(const char *which) {
  return !strcmp(which, "usr1") ? SIGUSR1 : SIGUSR2;
}

// Fill the pipe, then leave the end blocking, so a one-byte write waits.
static void fill(int fd) {
  static char block[chunk];
  REQUIRE(fcntl(fd, F_SETFL, O_NONBLOCK) == 0);
  while (write(fd, block, sizeof block) > 0) {}
  while (write(fd, block, 1) > 0) {}
  REQUIRE(errno == EAGAIN);
  REQUIRE(fcntl(fd, F_SETFL, 0) == 0);
}

static int child(char **argv) {
  const char *call = argv[2];
  int sig = restarting(argv[3]);
  int data = atoi(argv[4]);
  int ready = atoi(argv[5]);
  note_fd = atoi(argv[6]);
  install(SIGUSR1, sig == SIGUSR1 ? SA_RESTART : 0);
  install(SIGUSR2, sig == SIGUSR2 ? SA_RESTART : 0);
  if (!strcmp(call, "write")) fill(data);
  char byte = ready_byte;
  REQUIRE(write(ready, &byte, 1) == 1);
  ssize_t result;
  if (!strcmp(call, "read")) {
    result = read(data, &byte, 1);
  } else if (!strcmp(call, "write")) {
    result = write(data, &byte, 1);
  } else {
    struct pollfd wait = {.fd = data, .events = POLLIN};
    result = ppoll(&wait, 1, NULL, NULL);
  }
  if (result < 0) {
    say("%s %s\n", call, errno == EINTR ? "EINTR" : strerror(errno));
    return 0;
  }
  say("%s completed\n", call);
  return 0;
}

// After "ready" the child's only wait is the call itself.
static void wait_until_sleeping(pid_t pid) {
  char path[64];
  snprintf(path, sizeof path, "/proc/%d/stat", (int)pid);
  for (;;) {
    char stat[512] = {0};
    int fd = open(path, O_RDONLY);
    REQUIRE(fd >= 0);
    REQUIRE(read(fd, stat, sizeof stat - 1) > 0);
    close(fd);
    char *end = strrchr(stat, ')');
    REQUIRE(end != NULL);
    if (end[2] == 'S') return;
    usleep(1000);
  }
}

// Let the waiting call finish, so a restarted one returns.
static void complete(const char *call, int ours) {
  char byte = data_byte;
  if (strcmp(call, "write")) {
    REQUIRE(write(ours, &byte, 1) == 1);
    return;
  }
  static char block[chunk];
  REQUIRE(fcntl(ours, F_SETFL, O_NONBLOCK) == 0);
  while (read(ours, block, sizeof block) > 0) {}
}

static void *parent(void *unused) {
  char call[16], which[8];
  REQUIRE(sscanf(mode, "%15[a-z]-%7s", call, which) == 2);
  int data[2], ready[2], notes[2];
  REQUIRE(pipe(data) == 0 && pipe(ready) == 0 && pipe(notes) == 0);
  int theirs = strcmp(call, "write") ? data[0] : data[1];
  int ours = strcmp(call, "write") ? data[1] : data[0];
  char fds[3][16];
  snprintf(fds[0], sizeof fds[0], "%d", theirs);
  snprintf(fds[1], sizeof fds[1], "%d", ready[1]);
  snprintf(fds[2], sizeof fds[2], "%d", notes[1]);
  char *args[] = {(char *)self, "child", call, which, fds[0], fds[1], fds[2], NULL};
  char *env[] = {NULL};
  pid_t pid;
  REQUIRE(posix_spawn(&pid, self, NULL, NULL, args, env) == 0);
  char byte;
  REQUIRE(read(ready[0], &byte, 1) == 1);
  wait_until_sleeping(pid);
  int status;
  REQUIRE(kill(pid, SIGSTOP) == 0);
  REQUIRE(waitpid(pid, &status, WUNTRACED) == pid && WIFSTOPPED(status));
  REQUIRE(kill(pid, SIGUSR2) == 0);
  REQUIRE(kill(pid, SIGUSR1) == 0);
  REQUIRE(kill(pid, SIGCONT) == 0);
  char handled[2];
  REQUIRE(read(notes[0], handled, 1) == 1);
  REQUIRE(read(notes[0], handled + 1, 1) == 1);
  complete(call, ours);
  REQUIRE(waitpid(pid, &status, 0) == pid);
  REQUIRE(WIFEXITED(status) && WEXITSTATUS(status) == 0);
  return unused;
}

int main(int argc, char **argv) {
  REQUIRE(argc >= 2);
  if (!strcmp(argv[1], "child")) {
    REQUIRE(argc == 7);
    return child(argv);
  }
  self = argv[0];
  mode = argv[1];
  join(start(parent, NULL));
  return 0;
}

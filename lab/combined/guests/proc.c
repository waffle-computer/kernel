/* Signals and pipes between a process and its children, with one line of output when all is right. */
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { FULL = 65536, LATE_MS = 1000 };

static void nap(int ms) {
  struct timespec time = {ms / 1000, (ms % 1000) * 1000000L};
  nanosleep(&time, NULL);
}

/* A child waits to write `size` bytes into a full pipe. Its parent reads `taken` bytes and no more. */
static int room(size_t size, size_t taken) {
  static char bytes[FULL];
  int data[2], done[2];
  if (pipe(data) || pipe(done)) return 1;
  if (write(data[1], bytes, FULL) != FULL) return 2;
  pid_t child = fork();
  if (child == 0) {
    ssize_t n = write(data[1], bytes, size);
    _exit(write(done[1], &n, sizeof n) != sizeof n);
  }
  nap(30);
  for (size_t got = 0; got < taken;) {
    ssize_t n = read(data[0], bytes, taken - got);
    if (n <= 0) return 3;
    got += (size_t)n;
  }
  struct pollfd wait = {.fd = done[0], .events = POLLIN};
  int ready = poll(&wait, 1, LATE_MS);
  puts(ready == 1 ? "written" : "still waiting");
  fflush(stdout);
  kill(child, SIGKILL);
  waitpid(child, NULL, 0);
  return 0;
}

static volatile sig_atomic_t handled, nested, inside;
static void on_child(int signal) {
  (void)signal;
  if (inside) nested++;
  inside = 1;
  int saved = errno;
  while (waitpid(-1, NULL, WNOHANG) > 0)
    handled++;
  errno = saved;
  inside = 0;
}
/* Children that end while their parent forks the next ones. The handler must collect all, one at a time. */
static int children(int count) {
  struct sigaction action = {.sa_handler = on_child, .sa_flags = SA_RESTART};
  sigaction(SIGCHLD, &action, NULL);
  for (int i = 0; i < count; i++) {
    pid_t child = fork();
    if (child == 0) _exit(0);
    if (child < 0) return 1;
  }
  for (int i = 0; i < LATE_MS && handled < count; i++)
    nap(1);
  printf("%d collected, %d nested\n", (int)handled, (int)nested);
  return 0;
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "";
  long first = argc > 2 ? atol(argv[2]) : 0, second = argc > 3 ? atol(argv[3]) : 0;
  if (!strcmp(what, "room")) return room((size_t)first, (size_t)second);
  if (!strcmp(what, "children")) return children((int)first);
  return 64;
}

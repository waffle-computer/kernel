// Several who write to one terminal at the same time. Prints the same on Linux.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <pty.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

// More than any terminal has room for.
#define LONG 200000
#define PIECES 5
#define LINES 400
#define PRINTERS 4

static int master, slave;
static char text[LONG];

static void nap(int ms) { nanosleep(&(struct timespec){ms / 1000, ms % 1000 * 1000000L}, NULL); }

static void *write_all(void *letter) {
  static char other[LONG];
  char *from = *(char *)letter == 'a' ? text : other;
  if (from == other) memset(other, *(char *)letter, LONG);
  for (int done = 0; done < LONG;) {
    ssize_t n = write(slave, from + done, LONG - done);
    if (n <= 0) break;
    done += n;
  }
  return NULL;
}
static void *write_pieces(void *none) {
  struct iovec pieces[PIECES];
  for (int i = 0; i < PIECES; i++) pieces[i] = (struct iovec){text, LONG / PIECES};
  if (writev(slave, pieces, PIECES) != LONG) printf("not all pieces were written\n");
  return NULL;
}
static void *write_one(void *none) {
  if (write(slave, "b", 1) != 1) printf("the short one failed: %d\n", errno);
  return NULL;
}
static int child(void *(*work)(void *), void *argument) {
  // Or both would print what is still in the buffer.
  fflush(stdout);
  int pid = fork();
  if (pid != 0) return pid;
  work(argument);
  fflush(stdout);
  _exit(0);
}
// Until whoever writes has filled the terminal and can't go on.
static void until_full(void) {
  for (int before = -1, now = 0; now == 0 || now != before; nap(30)) {
    before = now;
    ioctl(master, FIONREAD, &now);
  }
}
// Reads so many bytes, and prints which letters came one after the other, and how many of each.
static void show(int wanted) {
  static char got[4096];
  int run = 0, total = 0;
  char last = 0;
  while (total < wanted) {
    ssize_t n = read(master, got, sizeof got);
    if (n <= 0) break;
    total += n;
    for (int i = 0; i < n; i++) {
      if (got[i] != last && run > 0) printf("%d %c, ", run, last);
      run = got[i] == last ? run + 1 : 1;
      last = got[i];
    }
  }
  printf("%d %c\n", run, last);
}
static void collect(int count) {
  while (count-- > 0) wait(NULL);
}

static void processes(void *(*first)(void *), void *(*second)(void *), int second_bytes) {
  child(first, "a");
  until_full();
  child(second, "b");
  nap(50);
  show(LONG + second_bytes);
  collect(2);
}
static void threads(void) {
  pthread_t both[2];
  if (pthread_create(&both[0], NULL, write_all, "a") != 0) {
    printf("built without threads\n");
    return;
  }
  until_full();
  pthread_create(&both[1], NULL, write_one, NULL);
  nap(50);
  show(LONG + 1);
  for (int i = 0; i < 2; i++) pthread_join(both[i], NULL);
}
// Whoever may not wait gets an error, and `poll` says that nothing can be written, also while there is room.
static void nonblocking(void) {
  int first = child(write_all, "a");
  until_full();
  int own = open(ptsname(master), O_RDWR | O_NONBLOCK | O_NOCTTY);
  struct pollfd asked = {own, POLLOUT};
  if (own < 0) printf("not opened: %d, ", errno);
  if (write(own, "b", 1) == 1) printf("written, ");
  else if (errno == EAGAIN) printf("EAGAIN, ");
  else printf("error %d, ", errno);
  printf("poll says %d\n", poll(&asked, 1, 0));
  kill(first, SIGKILL);
  collect(1);
}
// Reads until the short one has come. The first one is dead, or stopped, and must not hold it up.
static void until_short(void) {
  static char got[4096];
  for (;;) {
    ssize_t n = read(master, got, sizeof got);
    if (n <= 0 || memchr(got, 'b', n)) return;
  }
}
static void killed(void) {
  int first = child(write_all, "a");
  until_full();
  child(write_one, NULL);
  nap(50);
  kill(first, SIGKILL);
  waitpid(first, NULL, 0);
  until_short();
  collect(1);
  printf("the second one went on\n");
}
static void stopped(void) {
  int first = child(write_all, "a"), status;
  until_full();
  child(write_one, NULL);
  nap(50);
  kill(first, SIGSTOP);
  waitpid(first, &status, WUNTRACED);
  printf("%s, ", WIFSTOPPED(status) ? "stopped" : "not stopped");
  until_short();
  collect(1);
  printf("the second one went on, ");
  kill(first, SIGCONT);
  static char got[4096];
  struct pollfd more = {master, POLLIN};
  while (poll(&more, 1, 300) > 0 && read(master, got, sizeof got) > 0);
  collect(1);
  printf("and the first one too\n");
}
static void says(int signal) { write_one(NULL); }
// A handler that writes to the same terminal, while its own thread waits there.
static void handler(void) {
  struct sigaction action = {.sa_handler = says, .sa_flags = SA_RESTART};
  sigaction(SIGUSR1, &action, NULL);
  int first = child(write_all, "a");
  until_full();
  kill(first, SIGUSR1);
  nap(50);
  static char got[4096];
  int total = 0, others = 0;
  while (total < LONG + 1) {
    ssize_t n = read(master, got, sizeof got);
    if (n <= 0) break;
    total += n;
    for (int i = 0; i < n; i++) others += got[i] == 'b';
  }
  collect(1);
  printf("%d bytes, %d from the handler\n", total, others);
}
static int from_second, to_first;
static void waits(int signal) {
  char byte;
  if (read(from_second, &byte, 1) != 1) printf("nothing to read, ");
}
static void *write_and_tell(void *none) {
  write_one(NULL);
  if (write(to_first, "x", 1) != 1) printf("nobody listens, ");
  return NULL;
}
// A handler that waits for the second one, while its own thread is in the middle of its write.
static void handler_waits(void) {
  int ends[2];
  pipe(ends);
  from_second = ends[0], to_first = ends[1];
  struct sigaction action = {.sa_handler = waits, .sa_flags = SA_RESTART};
  sigaction(SIGUSR1, &action, NULL);
  int first = child(write_all, "a");
  until_full();
  child(write_and_tell, NULL);
  nap(50);
  kill(first, SIGUSR1);
  until_short();
  static char got[4096];
  struct pollfd more = {master, POLLIN};
  while (poll(&more, 1, 300) > 0 && read(master, got, sizeof got) > 0);
  collect(2);
  printf("both are through\n");
}
// Whoever may not wait writes a part. Then its write is over, though it lives on.
static void partial(void) {
  int own = open(ptsname(master), O_RDWR | O_NONBLOCK | O_NOCTTY);
  ssize_t n = write(own, text, LONG);
  printf("%s, ", n > 0 && n < LONG ? "a part" : "all or nothing");
  child(write_one, NULL);
  until_short();
  collect(1);
  printf("the second one went on\n");
}
// Lines of two pieces, as the C library writes them. None may be torn.
static void *print_lines(void *letter) {
  char line[40];
  memset(line, *(char *)letter, sizeof line);
  line[sizeof line - 1] = '\n';
  struct iovec pieces[] = {{line, 20}, {line + 20, sizeof line - 20}};
  for (int i = 0; i < LINES; i++) writev(slave, pieces, 2);
  return NULL;
}
static void lines(void) {
  static char *letters[PRINTERS] = {"a", "b", "c", "d"};
  for (int i = 0; i < PRINTERS; i++) child(print_lines, letters[i]);
  char line[40];
  int torn = 0;
  FILE *from = fdopen(dup(master), "r");
  for (int n = 0; n < PRINTERS * LINES && fread(line, 1, sizeof line, from) == sizeof line; n++) {
    for (size_t i = 1; i < sizeof line - 1; i++) if (line[i] != line[0]) { torn++; break; }
  }
  collect(PRINTERS);
  printf("%d lines torn\n", torn);
}

static double now_ns(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e9 + t.tv_nsec;
}
// What one write and the read of it cost, without anybody else, for a line in one piece and in two.
static void cost(void) {
  char line[40], got[64];
  memset(line, 'a', sizeof line);
  struct iovec pieces[] = {{line, 20}, {line + 20, sizeof line - 20}};
  for (int count = 1; count <= 2; count++) {
    if (count == 1) pieces[0].iov_len = sizeof line;
    else pieces[0].iov_len = 20;
    double from = now_ns();
    for (int i = 0; i < 20000; i++) {
      if (writev(slave, pieces, count) != sizeof line || read(master, got, sizeof got) != sizeof line) printf("wrong ");
    }
    printf("%.0f ", (now_ns() - from) / 20000);
  }
  printf("\n");
}

int main(int argc, char **argv) {
  struct termios raw = {0};
  cfmakeraw(&raw);
  if (argc < 2 || openpty(&master, &slave, NULL, &raw, NULL) < 0) return 2;
  memset(text, 'a', LONG);
  const char *name = argv[1];
  if (!strcmp(name, "short")) processes(write_all, write_one, 1);
  else if (!strcmp(name, "long")) processes(write_all, write_all, LONG);
  else if (!strcmp(name, "pieces")) processes(write_pieces, write_one, 1);
  else if (!strcmp(name, "threads")) threads();
  else if (!strcmp(name, "nonblocking")) nonblocking();
  else if (!strcmp(name, "killed")) killed();
  else if (!strcmp(name, "stopped")) stopped();
  else if (!strcmp(name, "handler")) handler();
  else if (!strcmp(name, "handler-waits")) handler_waits();
  else if (!strcmp(name, "partial")) partial();
  else if (!strcmp(name, "lines")) lines();
  else if (!strcmp(name, "cost")) cost();
  else return 2;
  return 0;
}

/* What programs do with a terminal. The first argument says what. */
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#define LETTERS 26
#define PIECE (LETTERS * 2048)
#define HUNG_UP 5

static char piece[PIECE];
static volatile sig_atomic_t noticed;
static void notice(int signal) { noticed = signal; }

static void fill(void) {
  for (int at = 0; at < PIECE; at++) piece[at] = 'a' + at % LETTERS;
}
static int put(const char *from, long count) {
  while (count > 0) {
    ssize_t done = write(1, from, count);
    if (done < 0) return 1;
    from += done;
    count -= done;
  }
  return 0;
}
/* So many letters in their order. */
static int letters(long count) {
  for (; count > PIECE; count -= PIECE)
    if (put(piece, PIECE)) return 1;
  return put(piece, count);
}
static int forever(void) {
  while (!put(piece, PIECE));
  return 1;
}
/* Prints, and does nothing more until a signal ends it. */
static int stray(void) {
  put("stray", 5);
  for (;;) pause();
}
static int raw(void) {
  struct termios now;
  if (tcgetattr(0, &now)) return 1;
  cfmakeraw(&now);
  return tcsetattr(0, TCSANOW, &now);
}
/* Prints without a pause, and says each new size, until it is the one with `rows`. */
static int sizes(int rows) {
  struct winsize size = {0};
  signal(SIGWINCH, notice);
  while (size.ws_row != rows) {
    if (put(piece, LETTERS)) return 1;
    if (!noticed) continue;
    noticed = 0;
    if (ioctl(1, TIOCGWINSZ, &size)) return 1;
    printf("<%d by %d>", size.ws_row, size.ws_col);
    fflush(stdout);
  }
  return 0;
}
/* Prints until its terminal is gone, and leaves a note. */
static int until_hung_up(const char *path) {
  struct sigaction action = {.sa_handler = notice};
  sigaction(SIGHUP, &action, 0);
  while (!noticed && !put(piece, PIECE));
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0 || write(fd, noticed == SIGHUP ? "hung up" : "cut off", 7) != 7) return 1;
  return HUNG_UP;
}
/* Answers every key at once. */
static int keys(void) {
  char key;
  if (raw() || put("ready", 5)) return 1;
  while (read(0, &key, 1) == 1 && key != 'q')
    if (put(&key, 1)) return 1;
  return 0;
}
/* Reads so many letters without any echo, slowly at first. */
static int paste(long count) {
  long at = 0;
  if (raw() || put("ready", 5)) return 1;
  usleep(50000);
  while (at < count) {
    ssize_t got = read(0, piece, sizeof piece);
    if (got <= 0) return 1;
    for (int i = 0; i < got; i++)
      if (piece[i] != 'a' + (at + i) % LETTERS) return 2;
    at += got;
  }
  return put("whole", 5);
}
/* Which of its descriptors are terminals, and what its input says. */
static int about(void) {
  char byte;
  printf("%d%d%d %zd%zd\n", isatty(0), isatty(1), isatty(2), read(0, &byte, 1), read(0, &byte, 1));
  fflush(stdout);
  fputs("error\n", stderr);
  return 3;
}

/* Says what a read finds, and whether it is still a terminal. */
static int end_of(int fd) {
  char byte;
  long got = read(fd, &byte, 1);
  printf("%ld %d\n", got, isatty(fd));
  return 0;
}
/* Its terminal has input that is over. It changes what could keep that from it, and reads the end. */
static int over(const char *how) {
  struct termios now;
  if (tcgetattr(0, &now)) return 1;
  now.c_cc[VEOF] = 0;
  if (!strcmp(how, "other")) now.c_cc[VEOF] = 'e';
  if (!strcmp(how, "quiet")) now.c_iflag &= ~IMAXBEL;
  if (!strcmp(how, "raw")) cfmakeraw(&now), now.c_cc[VMIN] = 1;
  if (tcsetattr(0, TCSANOW, &now)) return 1;
  /* Whoever feeds the terminal has time to do so. */
  usleep(50000);
  if (!strcmp(how, "nonblock") && fcntl(0, F_SETFL, O_NONBLOCK)) return 1;
  if (!strcmp(how, "poll")) {
    struct pollfd one = {.fd = 0, .events = POLLIN | POLLOUT};
    if (poll(&one, 1, -1) != 1) return 1;
    printf("in %d out %d hup %d, ", !!(one.revents & POLLIN), !!(one.revents & POLLOUT), !!(one.revents & POLLHUP));
  }
  if (!strcmp(how, "epoll")) {
    struct epoll_event one = {.events = EPOLLIN};
    int all = epoll_create1(0);
    if (epoll_ctl(all, EPOLL_CTL_ADD, 0, &one) || epoll_wait(all, &one, 1, -1) != 1) return 1;
    printf("in %d hup %d, ", !!(one.events & EPOLLIN), !!(one.events & EPOLLHUP));
  }
  if (strcmp(how, "child")) return end_of(0);
  /* It leads a session without a terminal, and takes this one. Then another process finds it by its name. */
  char *const args[] = {"glass", "over-by-name", 0};
  pid_t pid;
  int status;
  if (ioctl(0, TIOCSCTTY, 0) || posix_spawn(&pid, "/usr/bin/glass", 0, 0, args, 0)) return 1;
  return waitpid(pid, &status, 0) != pid || status;
}

int main(int count, char **args) {
  if (count < 2) return 1;
  const char *what = args[1];
  const char *more = count > 2 ? args[2] : "0";
  fill();
  if (!strcmp(what, "letters")) return letters(atol(more));
  if (!strcmp(what, "forever")) return forever();
  if (!strcmp(what, "sizes")) return sizes(atoi(more));
  if (!strcmp(what, "until-hung-up")) return until_hung_up(more);
  if (!strcmp(what, "keys")) return keys();
  if (!strcmp(what, "paste")) return paste(atol(more));
  if (!strcmp(what, "about")) return about();
  if (!strcmp(what, "stray")) return stray();
  if (!strcmp(what, "over")) return over(more);
  if (!strcmp(what, "over-by-name")) return end_of(open("/dev/tty", O_RDWR));
  return 1;
}

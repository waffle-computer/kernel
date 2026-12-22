/* Small programs that use a terminal in the ways that editors, pagers and shells do. Usage: term WHAT [ARGS] */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

static struct termios saved;
static volatile sig_atomic_t got;
static void note(int signal) { got = signal; }
static void restore(void) { tcsetattr(0, TCSANOW, &saved); }
static double now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}
static void handle(int signal, int flags) {
  struct sigaction action = {0};
  action.sa_handler = note;
  action.sa_flags = flags;
  sigaction(signal, &action, 0);
}
static void raw(int min, int time) {
  tcgetattr(0, &saved);
  struct termios next = saved;
  next.c_iflag &= ~(BRKINT | ICRNL | INPCK | ISTRIP | IXON);
  next.c_oflag &= ~OPOST;
  next.c_lflag &= ~(ECHO | ICANON | IEXTEN | ISIG);
  next.c_cc[VMIN] = min;
  next.c_cc[VTIME] = time;
  tcsetattr(0, TCSAFLUSH, &next);
  atexit(restore);
}

/* Prints each key as two digits until `q`. */
static int keys(void) {
  raw(1, 0);
  printf("ready");
  fflush(stdout);
  for (;;) {
    unsigned char key;
    if (read(0, &key, 1) != 1) return 1;
    if (key == 'q') break;
    printf("<%02x>", key);
    fflush(stdout);
  }
  printf("bye\r\n");
  return 0;
}
/* One read with a least count and a time limit. Says how much came and roughly how long it took. */
static int timed(int min, int time) {
  char buffer[64];
  raw(min, time);
  printf("ready");
  fflush(stdout);
  double start = now();
  int count = read(0, buffer, sizeof buffer);
  double took = now() - start;
  printf("got %d after %s\r\n", count, took >= time * 90 ? "the limit" : "less");
  return 0;
}
static void show_size(void) {
  struct winsize size;
  ioctl(0, TIOCGWINSZ, &size);
  printf("size %d %d\n", size.ws_row, size.ws_col);
  fflush(stdout);
}
static int sizes(int count) {
  handle(SIGWINCH, 0);
  show_size();
  while (count-- > 0) {
    while (!got) pause();
    got = 0;
    show_size();
  }
  return 0;
}
static int groups(void) {
  printf("pid %s group, session %s, foreground %s\n", getpid() == getpgrp() ? "leads its" : "is in a", getsid(0) == getppid() ? "of its parent" : "other", tcgetpgrp(0) == getpgrp() ? "yes" : "no");
  return 0;
}
/* Reads in the background after a handler for SIGTTIN, or with the signal ignored. */
static int background(const char *how) {
  char byte;
  if (!strcmp(how, "ignored")) signal(SIGTTIN, SIG_IGN);
  if (!strcmp(how, "caught")) handle(SIGTTIN, 0);
  int count = read(0, &byte, 1);
  int error = errno;
  printf("read %d %s signal %d\n", count, count < 0 ? strerror(error) : "", (int)got);
  return 0;
}
/* Says what its child does, as a shell sees it. */
static int watch(void) {
  pid_t child = fork();
  if (child == 0) {
    raise(SIGSTOP);
    // Once it has ended, nobody hears any more that it went on.
    usleep(100000);
    _exit(7);
  }
  int status;
  waitpid(child, &status, WUNTRACED);
  printf("stopped %d by %d\n", WIFSTOPPED(status), WSTOPSIG(status));
  kill(child, SIGCONT);
  waitpid(child, &status, WCONTINUED);
  printf("continued %d\n", WIFCONTINUED(status));
  waitpid(child, &status, 0);
  printf("ended %d with %d\n", WIFEXITED(status), WEXITSTATUS(status));
  return 0;
}
/* Waits for keys and for a pipe at once. */
static int both(void) {
  int ends[2];
  pipe(ends);
  if (fork() == 0) {
    usleep(50000);
    write(ends[1], "p", 1);
    _exit(0);
  }
  raw(1, 0);
  printf("ready");
  fflush(stdout);
  int seen = 0;
  while (seen != 3) {
    struct pollfd wanted[2] = {{0, POLLIN, 0}, {ends[0], POLLIN, 0}};
    int count = poll(wanted, 2, 5000);
    if (count <= 0) return printf("poll %d\r\n", count), 1;
    char byte;
    for (int i = 0; i < 2; i++) {
      if (!(wanted[i].revents & POLLIN)) continue;
      read(wanted[i].fd, &byte, 1);
      printf("[%s %c]", i ? "pipe" : "key", byte);
      fflush(stdout);
      seen |= 1 << i;
    }
  }
  printf("done\r\n");
  wait(0);
  return 0;
}
/* A terminal inside a program, as `script`, `tmux` and Python's `pty` make them. */
static int inner(void) {
  int master = posix_openpt(O_RDWR | O_NOCTTY);
  if (master < 0) return perror("openpt"), 1;
  grantpt(master);
  unlockpt(master);
  int peer = ioctl(master, TIOCGPTPEER, O_RDWR | O_NOCTTY);
  if (peer < 0) peer = open(ptsname(master), O_RDWR | O_NOCTTY);
  if (peer < 0) return perror("peer"), 1;
  pid_t child = fork();
  if (child == 0) {
    close(master);
    setsid();
    ioctl(peer, TIOCSCTTY, 0);
    for (int i = 0; i < 3; i++) dup2(peer, i);
    close(peer);
    char line[64];
    int count = read(0, line, sizeof line);
    printf("child read %d, foreground %d\n", count, tcgetpgrp(0) == getpid());
    fflush(stdout);
    pause();
    _exit(1);
  }
  close(peer);
  write(master, "hi\n", 3);
  char text[256];
  int used = 0;
  while (used < 200 && !(used > 0 && memchr(text, '1', used))) {
    int count = read(master, text + used, sizeof text - used);
    if (count <= 0) break;
    used += count;
  }
  for (int i = 0; i < used; i++) putchar(text[i] == '\r' ? '~' : text[i]);
  putchar('\n');
  write(master, "\003", 1);
  int status;
  waitpid(child, &status, 0);
  printf("ended by %d\n", WTERMSIG(status));
  return 0;
}
/* Computes without a call for so long, and with one more argument says first that it begins. */
static int spin(int ms, int says) {
  if (says) puts("spins"), fflush(stdout);
  volatile unsigned x = 1;
  for (double end = now() + ms; now() < end;)
    for (int i = 0; i < 200000; i++) x = x * 1664525 + 1013904223;
  printf("spun\n");
  return 0;
}
/* Prints so many lines as fast as it can. */
static int lines(int count) {
  for (int i = 0; i < count; i++) printf("line %06d of a long listing that somebody looks at while it goes by\n", i);
  return 0;
}
static int hangup(void) {
  handle(SIGHUP, 0);
  printf("waiting\n");
  fflush(stdout);
  while (!got) pause();
  char byte;
  int count = read(0, &byte, 1);
  FILE *file = fopen("/tmp/hangup", "w");
  fprintf(file, "signal %d, read %d, write %d\n", (int)got, count, (int)write(1, "x", 1));
  fclose(file);
  return 0;
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "";
  int number = argc > 2 ? atoi(argv[2]) : 0;
  if (!strcmp(what, "keys")) return keys();
  if (!strcmp(what, "timed")) return timed(number, atoi(argv[3]));
  if (!strcmp(what, "size")) return sizes(number);
  if (!strcmp(what, "groups")) return groups();
  if (!strcmp(what, "background")) return background(argv[2]);
  if (!strcmp(what, "watch")) return watch();
  if (!strcmp(what, "both")) return both();
  if (!strcmp(what, "inner")) return inner();
  if (!strcmp(what, "spin")) return spin(number, argc > 3);
  if (!strcmp(what, "lines")) return lines(number);
  if (!strcmp(what, "hangup")) return hangup();
  fprintf(stderr, "usage: term keys|timed|size|groups|background|watch|both|inner|spin|lines|hangup\n");
  return 2;
}

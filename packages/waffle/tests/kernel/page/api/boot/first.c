/* A small process number 1. The first argument says what it does. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/reboot.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <sys/wait.h>
#include <unistd.h>

enum { LETTERS = 26, PIECE = LETTERS * 256, EXITS_WITH = 42 };
static char piece[PIECE];

static int put(int fd, long count) {
  for (int at = 0; at < PIECE; at++) piece[at] = 'a' + at % LETTERS;
  for (long at = 0; at < count;) {
    long left = count - at;
    int from = at % LETTERS;
    ssize_t done = write(fd, piece + from, left < PIECE - from ? left : PIECE - from);
    if (done < 0) return 1;
    at += done;
  }
  return 0;
}
/* `letters COUNT END NOTE [TERMINAL]`: prints them, says in the file NOTE that they are all printed, and ends in some way. */
static int letters(char **args) {
  int fd = args[3] ? open(args[3], O_RDWR | O_NOCTTY) : 1;
  if (fd < 0 || put(fd, atol(args[0])) != 0) return 1;
  close(open(args[2], O_WRONLY | O_CREAT, 0644));
  if (strcmp(args[1], "crash") == 0) __builtin_trap();
  if (strcmp(args[1], "off") == 0) reboot(RB_POWER_OFF);
  if (strcmp(args[1], "restart") == 0) reboot(RB_AUTOBOOT);
  while (strcmp(args[1], "stay") == 0) pause();
  return EXITS_WITH;
}
/* As `init` does it: a shell in a session of its own gets the console, and the system ends with it. */
static int shell(void) {
  pid_t child = fork();
  if (child == 0) {
    setsid();
    if (ioctl(0, TIOCSCTTY, 0) != 0) _exit(1);
    tcsetpgrp(0, getpid());
    execl("/usr/bin/dash", "dash", "-i", (char *)NULL);
    _exit(127);
  }
  int status = 0;
  while (waitpid(child, &status, 0) < 0 && errno == EINTR);
  return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
/* What it is, and where its input and output go. */
static int about(char **args) {
  char cwd[64];
  printf("pid %d, parent %d, group %d, session %d\n", getpid(), getppid(), getpgrp(), getsid(0));
  printf("terminals %d%d%d, its own %d\n", isatty(0), isatty(1), isatty(2), open("/dev/tty", O_RDWR) >= 0);
  printf("in %s, %s, NAME=%s\n", getcwd(cwd, sizeof cwd), args[0], getenv("NAME"));
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) _exit(getppid() == 1 && getpid() > 1 ? 0 : 1);
  int status = 1;
  waitpid(child, &status, 0);
  printf("a child: %d\n", status);
  return 0;
}

/* As a program without a terminal, which leads its session: `/dev/console` doesn't become the session's terminal. */
static int console(void) {
  struct stat found;
  if (stat("/dev/console", &found) != 0) return 1;
  int fd = open("/dev/console", O_RDWR);
  if (fd < 0) return 2;
  dprintf(fd, "%s, device %u:%u, mode %o, group %u\n", ttyname(fd), major(found.st_rdev), minor(found.st_rdev),
          found.st_mode, found.st_gid);
  dprintf(fd, "its own %d\n", open("/dev/tty", O_RDWR) >= 0);
  int path = open("/dev/console", O_PATH);
  int changed = fchmod(path, 0600);
  dprintf(fd, "by its path: %d %s\n", changed, strerror(errno));
  /* The page closes the console now. */
  close(0), close(1), close(2), close(fd);
  close(open("/tmp/printed", O_WRONLY | O_CREAT, 0644));
  while (access("/tmp/go", F_OK) != 0) usleep(1000);
  int again = open("/dev/console", O_RDWR);
  if (again >= 0) return 3;
  return errno == ENXIO ? EXITS_WITH : 4;
}

static int size(void) {
  struct winsize found;
  if (ioctl(1, TIOCGWINSZ, &found) != 0) return 1;
  printf("%d %d\n", found.ws_row, found.ws_col);
  return 0;
}

int main(int count, char **args) {
  if (count < 2) return 2;
  if (strcmp(args[1], "letters") == 0) return letters(args + 2);
  if (strcmp(args[1], "shell") == 0) return shell();
  if (strcmp(args[1], "console") == 0) return console();
  if (strcmp(args[1], "size") == 0) return size();
  return about(args + 2);
}

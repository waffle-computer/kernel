// Differential Linux-parity fixture for pseudoterminals, following the calls
// terminal emulators and multiplexers make: posix_openpt, grantpt, unlockpt
// and ptsname; the TIOCGPTLCK/TIOCSPTLCK lock; openpty with login_tty in a
// child; forkpty; daemon; controlling-terminal acquisition; ttyname, the /dev/pts
// listing and the /dev/fd, /proc/self/fd and /dev/std* link texts. Built
// natively and with Waffle's continuation-fork profile; both print
// libc-pty-parity.expected. Terminal numbers never reach the output. A native
// run prints the mode and group its own /dev/pts is mounted with, which
// linux-parity-devpts.ts puts into what it expects.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pty.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#include <utmp.h>

#include "libc-fixture.h"

#ifndef TIOCGPTLCK
#define TIOCGPTLCK _IOR('T', 0x39, int)
#endif

enum { ROWS = 31, COLUMNS = 97, LINE_MAX_BYTES = 256 };
static const char pts_prefix[] = "/dev/pts/";

static const char *error_name(int error) {
  switch (error) {
  case 0:
    return "ok";
  case EIO:
    return "EIO";
  case EBADF:
    return "EBADF";
  case ENOTTY:
    return "ENOTTY";
  case EINVAL:
    return "EINVAL";
  case ERANGE:
    return "ERANGE";
  default:
    return "other";
  }
}

static int open_slave(const char *path) {
  return open(path, O_RDWR | O_NOCTTY | O_CLOEXEC);
}

// The lock a TIOCGPTLCK reports, or -1 when it fails.
static int lock_state(int master) {
  int locked = -1;
  return ioctl(master, TIOCGPTLCK, &locked) == 0 ? locked : -1;
}

static int is_pts_path(const char *path, int index) {
  char expected[64];
  snprintf(expected, sizeof expected, "%s%d", pts_prefix, index);
  return !strcmp(path, expected);
}

static int listed(int index) {
  char name[16];
  snprintf(name, sizeof name, "%d", index);
  DIR *dir = opendir("/dev/pts");
  check(dir != NULL, "open /dev/pts");
  int found = 0;
  for (struct dirent *entry; (entry = readdir(dir));) found |= !strcmp(entry->d_name, name);
  check(closedir(dir) == 0, "close /dev/pts");
  return found;
}

static int link_is(const char *link, const char *expected) {
  char text[PATH_MAX];
  ssize_t length = readlink(link, text, sizeof text - 1);
  if (length < 0)
    return 0;
  text[length] = 0;
  return !strcmp(text, expected);
}

static void check_multiplexer(void) {
  int master = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
  check(master >= 0, "posix_openpt");
  const char *path = ptsname(master);
  check(path != NULL, "ptsname");
  char slave_path[64];
  check(strlen(path) < sizeof slave_path, "ptsname length");
  strcpy(slave_path, path);
  int index = -1;
  check(ioctl(master, TIOCGPTN, &index) == 0, "TIOCGPTN");
  say("posix_openpt: ptsname-matches-TIOCGPTN=%d listed=%d master-isatty=%d\n",
      is_pts_path(slave_path, index), listed(index), isatty(master));

  int locked_before = lock_state(master);
  int slave = open_slave(slave_path);
  const char *locked_open = error_name(slave < 0 ? errno : 0);
  check(slave < 0 || close(slave) == 0, "close early slave");
  check(grantpt(master) == 0 && unlockpt(master) == 0, "grantpt and unlockpt");
  say("lock: before=%d locked-open=%s after-unlockpt=%d\n", locked_before, locked_open,
      lock_state(master));

  int lock = 1;
  check(ioctl(master, TIOCSPTLCK, &lock) == 0, "relock");
  int relocked = lock_state(master);
  slave = open_slave(slave_path);
  const char *relocked_open = error_name(slave < 0 ? errno : 0);
  check(slave < 0 || close(slave) == 0, "close relocked slave");
  lock = 0;
  check(ioctl(master, TIOCSPTLCK, &lock) == 0, "unlock again");
  say("relock: state=%d open=%s\n", relocked, relocked_open);

  slave = open_slave(slave_path);
  check(slave >= 0, "open slave");
  struct stat info;
  check(fstat(slave, &info) == 0, "fstat slave");
  char *name = ttyname(slave);
  char fd_link[64], dev_fd_link[64];
  snprintf(fd_link, sizeof fd_link, "/proc/self/fd/%d", slave);
  snprintf(dev_fd_link, sizeof dev_fd_link, "/dev/fd/%d", slave);
  say("slave: chr=%d mode=%o group=%u owner=%d isatty=%d ttyname=%d\n", S_ISCHR(info.st_mode),
      (unsigned)(info.st_mode & 07777), (unsigned)info.st_gid, info.st_uid == getuid(),
      isatty(slave), name != NULL && !strcmp(name, slave_path));
  say("links: proc-fd=%d dev-fd=%d\n", link_is(fd_link, slave_path),
      link_is(dev_fd_link, slave_path));
  say("ptsname_r: short-buffer=%s\n",
      error_name(ptsname_r(master, slave_path, strlen(pts_prefix))));
  check(close(slave) == 0 && close(master) == 0, "close terminal");
}

static void check_std_links(void) {
  say("std links: stdin=%d stdout=%d stderr=%d\n", link_is("/dev/stdin", "/proc/self/fd/0"),
      link_is("/dev/stdout", "/proc/self/fd/1"), link_is("/dev/stderr", "/proc/self/fd/2"));
}

// What a child sees on the terminal that became its controlling terminal and
// standard streams. The parent reads it from the master.
static void report_terminal(const char *label, const char *expected_name) {
  struct winsize size;
  char *name = ttyname(STDIN_FILENO);
  int sized = ioctl(STDIN_FILENO, TIOCGWINSZ, &size) == 0 && size.ws_row == ROWS &&
              size.ws_col == COLUMNS;
  int tty = open("/dev/tty", O_RDWR | O_CLOEXEC);
  printf("%s child: session-leader=%d foreground=%d ttyname=%d winsize=%d dev-tty=%d\n", label,
         tcgetsid(STDIN_FILENO) == getpid(), tcgetpgrp(STDIN_FILENO) == getpid(),
         name != NULL && (expected_name == NULL || !strcmp(name, expected_name)), sized,
         tty >= 0);
  fflush(stdout);
  _exit(0);
}

// Reads the child's line from the master or a pipe, without the terminal's CR.
static void relay_line(int from) {
  char line[LINE_MAX_BYTES];
  size_t used = 0;
  while (used < sizeof line - 1) {
    ssize_t got = read(from, line + used, 1);
    if (got < 0 && errno == EINTR)
      continue;
    check(got == 1, "read child line");
    if (line[used] == '\n')
      break;
    used += line[used] != '\r';
  }
  line[used] = 0;
  say("%s\n", line);
}

static void reap(pid_t child, const char *label) {
  int status = 0;
  check(waitpid(child, &status, 0) == child, "waitpid");
  say("%s: exited=%d code=%d\n", label, WIFEXITED(status), WEXITSTATUS(status));
}

static void check_login_tty(void) {
  struct winsize size = {.ws_row = ROWS, .ws_col = COLUMNS};
  int master = -1, slave = -1;
  char name[64];
  check(openpty(&master, &slave, name, NULL, &size) == 0, "openpty");
  say("openpty: name-is-pts=%d\n", !strncmp(name, pts_prefix, strlen(pts_prefix)));
  pid_t child = fork();
  check(child >= 0, "fork");
  if (child == 0) {
    close(master);
    if (login_tty(slave) != 0)
      _exit(2);
    report_terminal("login_tty", name);
  }
  check(close(slave) == 0, "parent close slave");
  relay_line(master);
  reap(child, "login_tty");
  check(close(master) == 0, "close openpty master");
}

static void check_forkpty(void) {
  struct winsize size = {.ws_row = ROWS, .ws_col = COLUMNS};
  int master = -1;
  pid_t child = forkpty(&master, NULL, NULL, &size);
  check(child >= 0, "forkpty");
  if (child == 0)
    report_terminal("forkpty", NULL);
  relay_line(master);
  reap(child, "forkpty");
  check(close(master) == 0, "close forkpty master");
}

// daemon() exits its caller with status 0 and goes on in a new process: a new
// session, the root directory and /dev/null as its standard streams.
static void check_daemon(void) {
  int report[2];
  check(pipe(report) == 0, "pipe");
  pid_t caller = fork();
  check(caller >= 0, "fork");
  if (caller == 0) {
    close(report[0]);
    pid_t before = getpid();
    // Start elsewhere, so the root directory below is daemon's doing.
    check(chdir("/dev") == 0, "chdir /dev");
    if (daemon(0, 0) != 0)
      _exit(3);
    char cwd[PATH_MAX];
    int root = getcwd(cwd, sizeof cwd) != NULL && !strcmp(cwd, "/");
    dprintf(report[1], "daemon: new-process=%d session-leader=%d root=%d null-stdio=%d%d%d\n",
            getpid() != before, getsid(0) == getpid(), root,
            link_is("/proc/self/fd/0", "/dev/null"), link_is("/proc/self/fd/1", "/dev/null"),
            link_is("/proc/self/fd/2", "/dev/null"));
    _exit(0);
  }
  check(close(report[1]) == 0, "close report writer");
  relay_line(report[0]);
  reap(caller, "daemon caller");
  check(close(report[0]) == 0, "close report");
}

int main(void) {
  check_multiplexer();
  check_std_links();
  check_login_tty();
  check_forkpty();
  check_daemon();
  return 0;
}

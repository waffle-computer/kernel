/* What toybox's `more` needs of toybox, so that its source stays as it is. */
#define _GNU_SOURCE
#include <ctype.h>
#include <fcntl.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <termios.h>
#include <unistd.h>

#define GLOBALS(...) static struct { __VA_ARGS__ } TT;
static struct {
  char **optargs;
  int optc, exitval;
} toys;

static inline void xputc(char c) { putchar(c); }
static inline void perror_msg(const char *format, const char *name) {
  fprintf(stderr, format, name);
  perror("");
  toys.exitval = 1;
}
static inline void xsendfile(int from, int to) {
  char buffer[4096];
  for (int count; (count = read(from, buffer, sizeof buffer)) > 0;) write(to, buffer, count);
}
static inline void loopfiles(char **names, void (*use)(int, char *)) {
  if (!*names) use(0, "-");
  for (; *names; names++) {
    int fd = open(*names, O_RDONLY);
    if (fd < 0) perror_msg("%s", *names);
    else use(fd, *names), close(fd);
  }
}
static inline void terminal_size(unsigned *columns, unsigned *rows) {
  struct winsize size;
  if (ioctl(1, TIOCGWINSZ, &size) == 0 && size.ws_row) *rows = size.ws_row, *columns = size.ws_col;
}
static void (*atEnd)(int);
static inline void end(void) { atEnd(0); }
static inline void sigatexit(void (*handler)(int)) {
  const int signals[] = {SIGHUP, SIGINT, SIGQUIT, SIGTERM};
  for (int i = 0; i < 4; i++) signal(signals[i], handler);
  atEnd = handler;
  atexit(end);
}
void more_main(void);
int main(int count, char **args) {
  toys.optc = count - 1;
  toys.optargs = args + 1;
  more_main();
  return toys.exitval;
}

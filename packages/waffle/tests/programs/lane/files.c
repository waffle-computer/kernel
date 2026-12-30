/* Locks and FIFOs that another process holds, and terminals. */
#include "other-half.h"
#include <pty.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <termios.h>

static const char *const LOCKED = "locked", *const FIFO = "fifo";

/* The kinds of lock that this one takes and holds until it is told, and then for a while. */
static int hold(const char *kind) {
  char word[1];
  int fd = open(LOCKED, O_RDWR);
  struct flock range = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_start = 5, .l_len = 10};
  if (!strcmp(kind, "whole") ? flock(fd, LOCK_EX) : fcntl(fd, F_SETLK, &range)) return 1;
  if (write(1, "held\n", 5) != 5) return 2;
  if (read(0, word, 1) != 0) return 3;
  rest(A_WHILE);
  return 0;
}
/* Its input ends when it is told. */
static pid_t holder(const char *kind, int *tells) {
  int from[2], to[2], in = dup(0), out = dup(1);
  char word[8];
  if (pipe2(from, O_CLOEXEC) || pipe2(to, O_CLOEXEC)) exit(1);
  fcntl(in, F_SETFD, FD_CLOEXEC), fcntl(out, F_SETFD, FD_CLOEXEC);
  fflush(stdout);
  dup2(to[0], 0), dup2(from[1], 1);
  pid_t pid = start("hold", kind);
  dup2(in, 0), dup2(out, 1);
  close(in), close(out), close(to[0]), close(from[1]);
  if (read(from[0], word, 5) != 5) exit(1);
  close(from[0]);
  *tells = to[1];
  return pid;
}
static void locks(void) {
  int fd = open(LOCKED, O_RDWR | O_CREAT, 0600), tells;
  pid_t other = holder("whole", &tells);
  say("flock, not now", flock(fd, LOCK_EX | LOCK_NB));
  close(tells);
  say("flock", flock(fd, LOCK_EX));
  ended(other);
  say("flock, given back", flock(fd, LOCK_UN));
  other = holder("range", &tells);
  struct flock range = {.l_type = F_RDLCK, .l_whence = SEEK_SET, .l_start = 0, .l_len = 8};
  say("who has it", fcntl(fd, F_GETLK, &range));
  printf("the other half: %d, type %d, from %d, %d bytes\n", range.l_pid == other, range.l_type == F_WRLCK, (int)range.l_start, (int)range.l_len);
  range = (struct flock){.l_type = F_RDLCK, .l_whence = SEEK_SET, .l_start = 0, .l_len = 8};
  say("a range, not now", fcntl(fd, F_SETLK, &range));
  close(tells);
  say("a range", fcntl(fd, F_SETLKW, &range));
  ended(other);
  range.l_type = F_UNLCK;
  say("a range, given back", fcntl(fd, F_SETLK, &range));
  other = holder("range", &tells);
  handle(SIGUSR1, count, 0);
  pid_t sender = keep_signalling(SIGUSR1);
  range.l_type = F_WRLCK;
  range.l_start = 8;
  say("a range, with a signal", fcntl(fd, F_SETLKW, &range));
  quiet(sender), close(tells), ended(other);
  close(fd), unlink(LOCKED);
}
static int fifo_end(const char *path) {
  rest(A_WHILE);
  int fd = open(path, O_WRONLY);
  return fd < 0 || write(fd, "through", 7) != 7;
}
static void fifos(void) {
  char word[16] = "";
  struct stat info;
  say("mkfifo", mkfifo(FIFO, 0600));
  say("once more", mkfifo(FIFO, 0600));
  say("open for writing, not now", open(FIFO, O_WRONLY | O_NONBLOCK));
  pid_t other = start("fifo_end", FIFO);
  int fd = open(FIFO, O_RDONLY);
  printf("open: %d, a FIFO: %d\n", fd > 2, fstat(fd, &info) == 0 && S_ISFIFO(info.st_mode));
  say("read", read(fd, word, sizeof word));
  printf("%s\n", word);
  say("read at the end", read(fd, word, sizeof word));
  ended(other);
  close(fd);
  other = keep_signalling(SIGUSR1);
  say("open, with a signal", open(FIFO, O_RDONLY));
  quiet(other);
  unlink(FIFO);
}
static void terminals(void) {
  int master, end;
  char word[16] = "";
  struct winsize size = {.ws_row = 7, .ws_col = 70};
  say("openpty", openpty(&master, &end, NULL, NULL, &size));
  memset(&size, 0, sizeof size);
  ioctl(end, TIOCGWINSZ, &size);
  printf("%d rows, %d columns, a terminal: %d\n", size.ws_row, size.ws_col, isatty(end));
  if (write(master, "line\n", 5) != 5) say("write", -1);
  say("read", read(end, word, sizeof word));
  printf("session of its own: %d\n", getsid(0) == getpid());
  /* What openpty opens is not the terminal of the session, and can be written too. */
  say("the terminal of the session", open("/dev/tty", O_RDWR));
  say("write", write(end, "x", 1));
  for (int what = TCIFLUSH; what <= TCIOFLUSH + 1; what++) say("tcflush", tcflush(end, what));
  for (int what = TCOOFF; what <= TCION + 1; what++) say("tcflow", tcflow(end, what));
  close(master), close(end);
  printf("no signal has come\n");
}

int main(int count, char **arguments) {
  self = arguments[0];
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (count == 3 && !strcmp(arguments[1], "hold")) return hold(arguments[2]);
  if (count == 3 && !strcmp(arguments[1], "fifo_end")) return fifo_end(arguments[2]);
  if (count == 3) return send_signal(arguments[1], arguments[2]);
  enter_folder();
  locks();
  fifos();
  terminals();
  leave_folder();
  return 0;
}

/* A terminal belongs to the whole process: what one thread does with it holds for the others. */
#include "common.h"
#include <pthread.h>
#include <stdatomic.h>
#include <sys/stat.h>

static pid_t copy(void) { return fork(); }

static void in_thread(void *(*work)(void *)) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, work, NULL) != 0) give_up("pthread_create");
  pthread_join(thread, NULL);
}

static void *uses(void *none) {
  printf("isatty %d", isatty(slave));
  printf(", poll %s", events_of(slave, POLLIN, PATIENCE_MS));
  printf(", read %s\n", got(slave));
  printf("write %s", put(slave, "out\n"));
  printf(", %s\n", exactly(master, 5));
  struct winsize size = {.ws_row = 33, .ws_col = 44};
  printf("size %s\n", did(ioctl(slave, TIOCSWINSZ, &size)));
  make_raw(slave, 1, 0);
  return NULL;
}
static void used(void) {
  open_pair();
  local_modes(slave, 0, ECHO);
  put(master, "in\n");
  in_thread(uses);
  struct winsize size;
  struct termios modes;
  ioctl(slave, TIOCGWINSZ, &size);
  tcgetattr(slave, &modes);
  printf("the first thread sees %d rows, %d columns, lines %d\n", size.ws_row, size.ws_col, (modes.c_lflag & ICANON) != 0);
}

/* `/dev/tty` is the same thing for both. */
static dev_t number;
static void *opens_tty(void *none) {
  struct stat there;
  int fd = open("/dev/tty", O_RDWR);
  printf("in a thread: %s", did(fd));
  printf(", the same %d", fstat(fd, &there) == 0 && there.st_rdev == number && S_ISCHR(there.st_mode));
  printf(", write %s\n", put(fd, "x"));
  close(fd);
  return NULL;
}
static void tty_there(void) {
  struct stat there;
  int fd = open("/dev/tty", O_RDWR);
  fstat(fd, &there);
  number = there.st_rdev;
  in_thread(opens_tty);
  printf("%s", exactly(master, 1));
  printf(", still open: %s\n", put(fd, "y"));
}
static void tty(void) { in_session(tty_there); }

/* The last close of the master hangs up, whoever does it. */
static void *closes_master(void *none) {
  close(master);
  return NULL;
}
static void *covers_master(void *none) {
  int null = open("/dev/null", O_RDWR);
  dup2(null, master);
  close(null);
  return NULL;
}
static void closed_by(const char *who, void *(*work)(void *)) {
  open_pair();
  int same = dup(master);
  close(same);
  printf("%s: before %s", who, events_of(slave, POLLOUT, 0));
  in_thread(work);
  printf(", after %s", events_of(slave, POLLOUT, 0));
  printf(", read %s\n", got(slave));
  close(slave);
}
static atomic_int is_opened, is_seen;
static void *opens_one(void *none) {
  open_pair();
  is_opened = 1;
  while (!is_seen) rest(1);
  return NULL;
}
static void closed(void) {
  closed_by("a second thread closes", closes_master);
  closed_by("a second thread puts something over it", covers_master);
  open_pair();
  int same = dup(master);
  in_thread(closes_master);
  printf("a copy is left: %s", events_of(slave, POLLOUT, 0));
  put(same, "line\n");
  printf(", read %s\n", got(slave));
  close(same);
  close(slave);
  pthread_t thread;
  pthread_create(&thread, NULL, opens_one, NULL);
  while (!is_opened) rest(1);
  close(master);
  printf("the first thread closes what the second one opened: %s", events_of(slave, POLLOUT, 0));
  printf(", read %s\n", got(slave));
  is_seen = 1;
  pthread_join(thread, NULL);
  close(slave);
}

/* A thread moves its whole process. */
static void *moves(void *none) {
  printf("setpgid %s", did(setpgid(0, 0)));
  printf(", %d\n", getpgrp() == getpid());
  return NULL;
}
static void *leads(void *none) {
  pid_t session = setsid();
  say(session == getpid() ? "setsid ok" : "setsid failed");
  return NULL;
}
static void session_by_thread(void) {
  in_thread(leads);
  say(getsid(0) == getpid() && getpgrp() == getpid() ? "the first thread is in it" : "not in it");
}
static void moved_by_thread(void) {
  in_thread(moves);
  printf("the first thread: %d\n", getpgrp() == getpid());
  struct job job = start(session_by_thread, SAME_GROUP);
  printf("%s", said(job));
  printf(", %s\n", said(job));
  puts(end_of(job));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {{"uses", used}, {"dev-tty", tty}, {"closes", closed}, {"moves", moved_by_thread}, {0}};
  return play(count, args, scenes);
}

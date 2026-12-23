/* Reads and writes of a terminal that may not wait, and who shares that. */
#include "common.h"

static pid_t copy(void) { return fork(); }

static void set_nonblocking(int fd, int on) {
  int flags = fcntl(fd, F_GETFL);
  fcntl(fd, F_SETFL, on ? flags | O_NONBLOCK : flags & ~O_NONBLOCK);
}
static const char *is_nonblocking(int fd) { return fcntl(fd, F_GETFL) & O_NONBLOCK ? "nonblocking" : "waits"; }

static void reads_twice(void) {
  hear();
  say(got(slave));
  hear();
  say("reads");
  say(got(slave));
}
/* The flag belongs to the open file: a copy and a child share it, another open of the same terminal doesn't. */
static void shared(void) {
  open_pair();
  int same = dup(slave), other = another_slave(O_RDWR);
  struct job child = start(reads_twice, SAME_GROUP);
  set_nonblocking(same, 1);
  printf("the first: %s, its copy: %s, another open: %s\n", is_nonblocking(slave), is_nonblocking(same), is_nonblocking(other));
  printf("the first: %s", got(slave));
  printf(", its copy: %s\n", got(same));
  tell(child);
  printf("a child: %s\n", said(child));
  set_nonblocking(slave, 0);
  printf("cleared, the copy: %s\n", is_nonblocking(same));
  tell(child);
  until_in(child, "reads");
  printf("a child says %s\n", murmur(child));
  put(master, "line\n");
  printf("then it reads %s\n", said(child));
  puts(end_of(child));
}

/* The same on devices that never make anybody wait. */
static void devices(void) {
  static const char *const paths[] = {"/dev/null", "/dev/zero", "/dev/urandom"};
  for (size_t at = 0; at < sizeof paths / sizeof *paths; at++) {
    int fd = open(paths[at], O_RDWR), same = dup(fd), other = open(paths[at], O_RDWR);
    set_nonblocking(same, 1);
    printf("%s: %s, its copy: %s, another open: %s", paths[at], is_nonblocking(fd), is_nonblocking(same), is_nonblocking(other));
    char byte;
    printf(", read %d", (int)read(fd, &byte, 1));
    set_nonblocking(fd, 0);
    printf(", cleared, the copy: %s\n", is_nonblocking(same));
  }
}

/* Setting the flag doesn't end a wait that has begun. */
static void waits_with_it(void) {
  say("reads");
  say(got(slave));
}
static void set_late(void) {
  open_pair();
  struct job child = start(waits_with_it, SAME_GROUP);
  until_in(child, "reads");
  set_nonblocking(slave, 1);
  printf("after the flag was set it says %s\n", murmur(child));
  put(master, "line\n");
  printf("then it reads %s\n", said(child));
  puts(end_of(child));
}

static void one_cell(const char *typed, int least, int time, int is_raw) {
  struct termios modes;
  open_pair();
  modes = raw_modes(slave, least, time);
  if (!is_raw) modes.c_lflag |= ICANON;
  tcsetattr(slave, TCSANOW, &modes);
  int own = another_slave(O_RDWR | O_NONBLOCK);
  put(master, typed);
  if (is_raw) until_holds(slave, (int)strlen(typed));
  else rest(AT_REST_MS / 10);
  const char *before = events_of(own, POLLIN, 0);
  printf(" | %s, %s", before, got_up_to(own, 4));
  close(own);
  close_pair();
}
/* What poll says, and then what a read of 4 bytes gives. */
static void table(void) {
  static const int settings[][2] = {{0, 0}, {0, 1}, {1, 0}, {1, 1}, {3, 0}, {3, 1}};
  for (int is_raw = 1; is_raw >= 0; is_raw--)
    for (size_t at = 0; at < sizeof settings / sizeof *settings; at++) {
      const int *set = settings[at];
      printf("%s MIN %d TIME %d", is_raw ? "raw" : "lines", set[0], set[1]);
      one_cell("", set[0], set[1], is_raw);
      one_cell("a", set[0], set[1], is_raw);
      one_cell("a\n", set[0], set[1], is_raw);
      puts("");
    }
}

/* A write takes what fits, and then says EAGAIN until somebody reads. */
static void writes(void) {
  open_pair();
  make_raw(slave, 1, 0);
  set_nonblocking(slave, 1);
  /* More than there is room for. */
  static char many[1 << 18];
  ssize_t first = write(slave, many, sizeof many);
  printf("a part of it: %d\n", first > 0 && first < (ssize_t)sizeof many);
  int all = (int)first + fill_up();
  const char *full = put(slave, "y");
  printf("full: %s, poll %s\n", full, events_of(slave, POLLOUT, 0));
  int read_back = 0;
  static char bytes[4096];
  set_nonblocking(master, 1);
  while (read_back < all) {
    struct pollfd ask = {master, POLLIN, 0};
    if (poll(&ask, 1, PATIENCE_MS) <= 0) break;
    ssize_t count = read(master, bytes, sizeof bytes);
    if (count > 0) read_back += (int)count;
  }
  printf("all of it came out: %d, then the master %s\n", read_back == all, got(master));
  printf("room again: poll %s", events_of(slave, POLLOUT, PATIENCE_MS));
  printf(", write %s", put(slave, "y"));
  printf(", %s\n", exactly(master, 1));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {{"shared", shared}, {"devices", devices}, {"set-late", set_late}, {"table", table}, {"writes", writes}, {0}};
  return play(count, args, scenes);
}

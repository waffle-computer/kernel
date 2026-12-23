/*
 * Files of `/proc` that stay open while their process stops, runs another program, ends and is collected. Its own child is
 * the process, and does what a letter tells it.
 */
#include "common.h"
#include <signal.h>

static int orders, replies;
static pid_t target;

static void obey(char **args) {
  (void)args;
  tell(1, 'r');
  for (char order; (order = hear(0)) != 0;) {
    char *command[] = {"second", "obey", "and more", NULL};
    if (order == 'x') execv("second-name", command);
    if (order == 's') raise(SIGSTOP);
    tell(1, 'r');
  }
}
static void begin_target(void) {
  int up[2], down[2];
  close_others();
  two_ends(up);
  two_ends(down);
  unlink("second-name");
  must(symlink(path_of("proc-files"), "second-name"), "symlink");
  target = checked(fork());
  if (target == 0) {
    char *command[] = {"first", "obey", NULL};
    must(dup2(up[1], 1), "dup2");
    must(dup2(down[0], 0), "dup2");
    close_others();
    execv(path_of("proc-files"), command);
    _exit(1);
  }
  close(up[1]);
  close(down[0]);
  replies = up[0];
  orders = down[1];
  expect(replies, 'r');
  state_until(proc_path(target, "stat"), 'S');
}
static void stop_target(void) {
  tell(orders, 's');
  puts(news(target, WUNTRACED));
}
static void continue_target(void) {
  send_to(target, SIGCONT);
  expect(replies, 'r');
  state_until(proc_path(target, "stat"), 'S');
}
static void exec_target(void) {
  tell(orders, 'x');
  expect(replies, 'r');
}
static void end_target(void) {
  send_to(target, SIGKILL);
  until_zombie(target);
}
static int opened(const char *name) { return (int)must(open(proc_path(target, name), O_RDONLY), name); }
/* Byte by byte, as `read` of a shell does. */
static void read_slowly(int fd, char *text, int most) {
  size_t length = strlen(text);
  while (most-- != 0 && length < TEXT - 1 && read(fd, text + length, 1) == 1) length++;
  text[length] = 0;
}
static const char *said(const char *text) {
  static char line[2][160];
  static int next;
  char *own = line[next++ % 2];
  snprintf(own, sizeof line[0], "%s, %s", field_of(text, "Name:\t"), field_of(text, "State:\t"));
  return own;
}
static const char *at_start(int fd) {
  static char text[TEXT];
  ssize_t length = pread(fd, text, sizeof text - 1, 0);
  if (length < 0) return error_name(errno);
  text[length] = 0;
  return said(text);
}

/* The text is made once, by the read at the start, and whoever has the descriptor goes on in it. */
static void once(char **args) {
  (void)args;
  static char text[TEXT], now[TEXT];
  begin_target();
  int fd = opened("status");
  read_slowly(fd, text, 3);
  exec_target();
  stop_target();
  read_slowly(fd, text, -1);
  printf("what was begun before: %s\n", said(text));
  read_path(proc_path(target, "status"), now, sizeof now);
  printf("a new one: %s\n", said(now));
  lseek(fd, 0, SEEK_SET);
  text[0] = 0;
  read_slowly(fd, text, -1);
  printf("from the start again: %s\n", said(text));
  continue_target();
  printf("a read at 0: %s\n", at_start(fd));
  end_target();
  puts(end_of(target));
}
static void shared(char **args) {
  (void)args;
  static char text[TEXT];
  begin_target();
  int fd = opened("status"), copy = dup(fd), line[2];
  read_slowly(fd, text, 4);
  stop_target();
  read_slowly(copy, text, 6);
  close(fd);
  two_ends(line);
  pid_t reader = checked(fork());
  if (reader == 0) {
    static char part[TEXT];
    read_slowly(copy, part, 5);
    _exit(write(line[1], part, 5) != 5);
  }
  close(line[1]);
  puts(end_of(reader));
  read_all(line[0], text + strlen(text), 6);
  read_slowly(copy, text, -1);
  printf("four that have it, one text: %s\n", said(text));
  end_target();
  puts(end_of(target));
}
static void new_program(char **args) {
  (void)args;
  static char text[64];
  begin_target();
  int fd = opened("cmdline");
  must(pread(fd, text, 5, 0), "pread");
  printf("before: %s\n", text);
  exec_target();
  ssize_t length = pread(fd, text, sizeof text, 0);
  printf("after: %s, %zd bytes, %s\n", text, length, text + strlen("second") + 1);
  end_target();
  puts(end_of(target));
}
/* Nothing asks the process again for a text that somebody has begun to read. */
static void begun(char **args) {
  (void)args;
  static char text[TEXT];
  begin_target();
  int fd = opened("status");
  read_slowly(fd, text, 5);
  end_target();
  puts(end_of(target));
  read_slowly(fd, text, -1);
  puts(said(text));
}
static void collected(char **args) {
  (void)args;
  static char text[TEXT];
  begin_target();
  struct stat about;
  int fd = opened("status"), folder = (int)must(open(proc_path(target, ""), O_RDONLY | O_DIRECTORY), "open");
  DIR *list = opendir(proc_path(target, ""));
  int has_entries = readdir(list) != NULL;
  end_target();
  puts(end_of(target));
  printf("a text from the open file: %s\n", answer(read(fd, text, 8)));
  printf("at 0: %s\n", answer(pread(fd, text, 8, 0)));
  printf("its path: %s, its folder: %s\n", answer(open(proc_path(target, "status"), O_RDONLY)),
         answer(stat(proc_path(target, ""), &about)));
  printf("through the open folder: %d\n", openat(folder, "status", O_RDONLY) >= 0);
  int left = 0;
  rewinddir(list);
  while (readdir(list)) left++;
  printf("the folder had entries: %d, and now %d\n", has_entries, left);
}
static const char *const names[] = {"status", "stat", "statm", "comm", "cmdline"};
static void ends(char **args) {
  (void)args;
  begin_target();
  for (int at = 0; at < 5; at++) {
    int fd = opened(names[at]);
    off_t end = lseek(fd, 3, SEEK_END);
    printf("%s: 3 after the end is %s %d\n", names[at], answer(end), end > 0 ? (int)end : 0);
    close(fd);
  }
  end_target();
  puts(end_of(target));
}
static void sizes(char **args) {
  (void)args;
  static char text[TEXT], slow[TEXT];
  begin_target();
  for (int at = 0; at < 5; at++) {
    struct stat about;
    int fd = opened(names[at]);
    must(fstat(fd, &about), "fstat");
    ssize_t length = read_all(fd, text, sizeof text);
    lseek(fd, 0, SEEK_SET);
    slow[0] = 0;
    read_slowly(fd, slow, (int)sizeof slow);
    printf("%s: size %d, has text: %d, the same slowly: %d\n", names[at], (int)about.st_size, length > 0,
           memcmp(text, slow, (size_t)(length > 0 ? length : 0)) == 0);
    close(fd);
  }
  struct stat about;
  must(lstat(proc_path(target, "exe"), &about), "lstat");
  ssize_t length = readlink(proc_path(target, "exe"), text, sizeof text - 1);
  text[length > 0 ? length : 0] = 0;
  printf("exe: size %d, %s\n", (int)about.st_size, text);
  end_target();
  puts(end_of(target));
}
static void states(char **args) {
  (void)args;
  begin_target();
  const char *stat = proc_path(target, "stat");
  printf("it waits: %c\n", state_until(stat, 'S'));
  stop_target();
  printf("stopped: %c\n", state_until(stat, 'T'));
  continue_target();
  printf("goes on and waits: %c\n", state_until(stat, 'S'));
  end_target();
  printf("ended: %c\n", state_at(proc_path(target, "stat")));
  puts(end_of(target));
}
static void computes(char **args) {
  (void)args;
  target = checked(fork());
  if (target == 0) {
    not_forever();
    for (volatile int at = 0;; at++) continue;
  }
  printf("it computes: %c\n", state_until(proc_path(target, "stat"), 'R'));
  send_to(target, SIGSTOP);
  printf("%s: %c\n", news(target, WUNTRACED), state_until(proc_path(target, "stat"), 'T'));
  end_target();
  printf("ended: %c\n", state_at(proc_path(target, "stat")));
  puts(end_of(target));
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"obey", obey}, {"once", once}, {"shared", shared}, {"new-program", new_program},
                                     {"collected", collected}, {"sizes", sizes}, {"ends", ends}, {"begun", begun}, {"states", states}, {"computes", computes}, {0}},
              args);
}

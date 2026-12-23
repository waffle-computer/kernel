/* Watching files with inotify. The same program runs on Linux: cc watch.c && ./a.out DIRECTORY */
#include "test.h"
#include "inotify.h"
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/stat.h>

static const char *const NAMES[] = {"ACCESS", "MODIFY", "ATTRIB", "CLOSE_WRITE", "CLOSE", "OPEN", "FROM", "TO", "CREATE", "DELETE", "DELETE_SELF", "MOVE_SELF", "?", "UNMOUNT", "OVERFLOW", "IGNORED"};
#define CHANGES (IN_CREATE | IN_DELETE | IN_MODIFY | IN_ATTRIB | IN_MOVED_FROM | IN_MOVED_TO | IN_DELETE_SELF | IN_MOVE_SELF)
#define USES (IN_OPEN | IN_CLOSE | IN_ACCESS)

/* What was read, as words: `2:CREATE/ name` is of watch 2, about a directory. */
static char seen[1 << 16];
static char buffer[1 << 16] __attribute__((aligned(8)));
static uint32_t cookies[2];
static int describe(ssize_t bytes) {
  char *to = seen;
  int count = 0;
  *to = 0;
  for (char *at = buffer; at < buffer + bytes; count++) {
    struct inotify_event *event = (struct inotify_event *)at;
    int bit = 0;
    while (!(event->mask & (1u << bit))) bit++;
    if (count) *to++ = '|';
    if (event->wd != 1) to += sprintf(to, "%d:", event->wd);
    to += sprintf(to, "%s%s", NAMES[bit], event->mask & IN_ISDIR ? "/" : "");
    if (event->len) to += sprintf(to, " %s", event->name);
    if (event->mask & (IN_MOVED_FROM | IN_MOVED_TO)) cookies[bit & 1] = event->cookie;
    at += sizeof *event + event->len;
    if (to > seen + sizeof seen - 600) break;
  }
  return count;
}
static int hear(int fd) {
  ssize_t bytes = read(fd, buffer, sizeof buffer);
  return bytes < 0 ? (seen[0] = 0, -1) : describe(bytes);
}
#define HEARD(fd, wanted) do { \
  hear(fd); \
  if (strcmp(seen, wanted)) { failed++; printf("BAD %s:%d\n  heard  %s\n  wanted %s\n", __func__, __LINE__, seen, wanted); } \
} while (0)

static void put(const char *path, const char *text) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (write(fd, text, strlen(text)) != (ssize_t)strlen(text)) failed++;
  close(fd);
}
static int listen_(const char *path, uint32_t mask) {
  int fd = inotify_init1(IN_NONBLOCK);
  IS(inotify_add_watch(fd, path, mask), 1);
  return fd;
}
static pid_t start(void (*child)(void)) {
  fflush(stdout);
  pid_t pid = fork();
  if (pid != 0) return pid;
  child();
  _exit(0);
}

static void names(void) {
  mkdir("in", 0755);
  mkdir("out", 0755);
  int fd = listen_("in", CHANGES);
  put("in/a", "one");
  HEARD(fd, "CREATE a|MODIFY a");
  put("in/a", "two");
  HEARD(fd, "MODIFY a");
  IS(chmod("in/a", 0600), 0);
  IS(rename("in/a", "in/b"), 0);
  HEARD(fd, "ATTRIB a|FROM a|TO b");
  IS(cookies[0] == cookies[1] && cookies[0] != 0, 1);
  IS(rename("in/b", "out/b"), 0);
  IS(rename("out/b", "in/c"), 0);
  HEARD(fd, "FROM b|TO c");
  IS(cookies[0] != cookies[1], 1);
  put("in/d", "");
  IS(rename("in/d", "in/c"), 0);
  HEARD(fd, "CREATE d|FROM d|TO c");
  IS(link("in/c", "in/e"), 0);
  IS(link("in/c", "out/e"), 0);
  IS(symlink("c", "in/f"), 0);
  HEARD(fd, "CREATE e|CREATE f");
  put("out/e", "through another name");
  HEARD(fd, "");
  IS(chmod("in/f", 0640), 0);
  HEARD(fd, "ATTRIB c");
  IS(mkdir("in/g", 0755), 0);
  IS(chmod("in/g", 0700), 0);
  put("in/g/deep", "not told");
  IS(unlink("in/g/deep"), 0);
  IS(rename("in/g", "in/h"), 0);
  IS(rmdir("in/h"), 0);
  HEARD(fd, "CREATE/ g|ATTRIB/ g|FROM/ g|TO/ h|DELETE/ h");
  IS(chmod("in", 0700), 0);
  HEARD(fd, "ATTRIB/");
  IS(unlink("in/c"), 0);
  IS(unlink("in/e"), 0);
  IS(unlink("in/f"), 0);
  HEARD(fd, "DELETE c|DELETE e|DELETE f");
  /* Names of every length, also of the longest. */
  char name[300] = "in/", wanted[600] = "";
  for (int length = 1; length <= 255; length += length < 40 ? 1 : 43) {
    memset(name + 3, 'x', length);
    name[3 + length] = 0;
    close(open(name, O_CREAT | O_WRONLY, 0600));
    snprintf(wanted, sizeof wanted, "CREATE %s|DELETE %s", name + 3, name + 3);
    unlink(name);
    HEARD(fd, wanted);
  }
  put("in/mkdir-fails", "x");
  hear(fd);
  FAILS(mkdir("in/mkdir-fails", 0755), EEXIST);
  FAILS(rename("in/nothing", "in/other"), ENOENT);
  FAILS(rmdir("in/mkdir-fails"), ENOTDIR);
  HEARD(fd, "");
  IS(unlink("in/mkdir-fails"), 0);
  hear(fd);
  IS(unlink("out/e"), 0);
  IS(rename("in", "moved"), 0);
  IS(rename("out", "moved/in"), 0);
  HEARD(fd, "MOVE_SELF|TO/ in");
  IS(rename("moved/in", "out"), 0);
  IS(rmdir("moved"), 0);
  HEARD(fd, "FROM/ in|DELETE_SELF|IGNORED");
  IS(rmdir("out"), 0);
  close(fd);
}

static void uses(void) {
  mkdir("in", 0755);
  int fd = listen_("in", CHANGES | USES);
  put("in/a", "text");
  HEARD(fd, "CREATE a|OPEN a|MODIFY a|CLOSE_WRITE a");
  char byte;
  int file = open("in/a", O_RDONLY);
  IS(read(file, &byte, 1), 1);
  IS(pread(file, &byte, 1, 2), 1);
  IS(close(file), 0);
  HEARD(fd, "OPEN a|ACCESS a|CLOSE a");
  put("in/a", "again");
  HEARD(fd, "OPEN a|MODIFY a|CLOSE_WRITE a");
  IS(truncate("in/a", 2), 0);
  HEARD(fd, "MODIFY a");
  file = open("in/a", O_RDWR);
  IS(ftruncate(file, 1), 0);
  IS(pwrite(file, "xy", 2, 5), 2);
  struct timespec both[2] = {{1, 0}, {2, 0}};
  IS(futimens(file, both), 0);
  IS(fchmod(file, 0600), 0);
  IS(utimensat(AT_FDCWD, "in/a", both, 0), 0);
  IS(close(file), 0);
  HEARD(fd, "OPEN a|MODIFY a|ATTRIB a|CLOSE_WRITE a");
  /* A second descriptor of the same open file. */
  file = open("in/a", O_WRONLY | O_APPEND);
  int second = dup(file);
  IS(close(file), 0);
  IS(write(second, "x", 1), 1);
  IS(close(second), 0);
  HEARD(fd, "OPEN a|MODIFY a|CLOSE_WRITE a");
  file = open("in/a", O_RDONLY);
  second = dup(file);
  IS(read(second, &byte, 1), 1);
  IS(close(file), 0);
  IS(close(second), 0);
  HEARD(fd, "OPEN a|ACCESS a|CLOSE a");
  /* Each alone, because equal events in a row are one. */
  file = open("in/a", O_RDONLY);
  IS(fchmod(file, 0644), 0);
  HEARD(fd, "OPEN a|ATTRIB a");
  IS(futimens(file, both), 0);
  HEARD(fd, "ATTRIB a");
  IS(close(file), 0);
  HEARD(fd, "CLOSE a");
  IS(utimensat(AT_FDCWD, "in/a", both, 0), 0);
  HEARD(fd, "ATTRIB a");
  IS(unlink("in/a"), 0);
  IS(rmdir("in"), 0);
  close(fd);
}

static void itself(void) {
  put("file", "x");
  int fd = listen_("file", CHANGES | IN_OPEN | IN_CLOSE);
  put("file", "y");
  HEARD(fd, "OPEN|MODIFY|CLOSE_WRITE");
  IS(rename("file", "other"), 0);
  IS(chmod("other", 0600), 0);
  HEARD(fd, "MOVE_SELF|ATTRIB");
  IS(link("other", "third"), 0);
  IS(unlink("other"), 0);
  HEARD(fd, "ATTRIB");
  int file = open("third", O_WRONLY);
  IS(unlink("third"), 0);
  IS(write(file, "still there", 11), 11);
  HEARD(fd, "OPEN|ATTRIB|MODIFY");
  IS(close(file), 0);
  HEARD(fd, "CLOSE_WRITE|DELETE_SELF|IGNORED");
  FAILS(inotify_rm_watch(fd, 1), EINVAL);
  close(fd);
  /* One that is replaced, and one that has gone while nobody listened for that. */
  put("old", "x");
  put("new", "x");
  fd = listen_("old", CHANGES);
  IS(rename("new", "old"), 0);
  HEARD(fd, "ATTRIB|DELETE_SELF|IGNORED");
  IS(inotify_add_watch(fd, "old", IN_CREATE), 2);
  IS(unlink("old"), 0);
  HEARD(fd, "2:IGNORED");
  close(fd);
}

static void masks(void) {
  mkdir("in", 0755);
  put("in/a", "");
  symlink("a", "in/link");
  int fd = listen_("in", IN_CREATE);
  put("in/b", "x");
  HEARD(fd, "CREATE b");
  IS(inotify_add_watch(fd, "in/../in", IN_DELETE), 1);
  put("in/c", "x");
  unlink("in/c");
  HEARD(fd, "DELETE c");
  IS(inotify_add_watch(fd, "in", IN_CREATE | IN_MASK_ADD), 1);
  put("in/c", "x");
  unlink("in/c");
  HEARD(fd, "CREATE c|DELETE c");
  FAILS(inotify_add_watch(fd, "in", IN_CREATE | IN_MASK_CREATE), EEXIST);
  FAILS(inotify_add_watch(fd, "in", IN_MASK_CREATE | IN_MASK_ADD | IN_CREATE), EINVAL);
  FAILS(inotify_add_watch(fd, "in", 0), EINVAL);
  FAILS(inotify_add_watch(fd, "in/a", IN_MODIFY | IN_ONLYDIR), ENOTDIR);
  FAILS(inotify_add_watch(fd, "in/none", IN_MODIFY), ENOENT);
  FAILS(inotify_add_watch(fd, "in/a/b", IN_MODIFY), ENOTDIR);
  FAILS(inotify_add_watch(0, "in", IN_MODIFY), EINVAL);
  FAILS(inotify_add_watch(77, "in", IN_MODIFY), EBADF);
  FAILS(inotify_init1(1), EINVAL);
  /* The link itself, and what it leads to. */
  int link = listen_("in/link", CHANGES | IN_DONT_FOLLOW);
  IS(inotify_add_watch(fd, "in/link", CHANGES), 2);
  put("in/link", "x");
  HEARD(fd, "2:MODIFY");
  HEARD(link, "");
  IS(unlink("in/link"), 0);
  HEARD(fd, "DELETE link");
  HEARD(link, "ATTRIB|DELETE_SELF|IGNORED");
  close(link);
  IS(inotify_rm_watch(fd, 2), 0);
  put("in/a", "y");
  HEARD(fd, "2:IGNORED");
  FAILS(inotify_rm_watch(fd, 2), EINVAL);
  IS(inotify_add_watch(fd, "in/a", IN_MODIFY | IN_ONESHOT), 3);
  put("in/a", "once and again");
  HEARD(fd, "3:MODIFY|3:IGNORED");
  /* Two instances do not know of each other. */
  int other = listen_("in", IN_DELETE);
  unlink("in/a");
  HEARD(fd, "DELETE a");
  HEARD(other, "DELETE a");
  close(fd);
  unlink("in/b");
  HEARD(other, "DELETE b");
  close(other);
  IS(rmdir("in"), 0);
}

static void open_files(void) {
  mkdir("in", 0755);
  mkdir("out", 0755);
  int before = open("in/log", O_CREAT | O_WRONLY | O_APPEND, 0644);
  int fd = listen_("in", IN_MODIFY | IN_CLOSE);
  /* It was open before anybody listened. */
  IS(write(before, "x", 1), 1);
  HEARD(fd, "MODIFY log");
  IS(rename("in/log", "in/log.1"), 0);
  IS(write(before, "x", 1), 1);
  HEARD(fd, "MODIFY log.1");
  IS(rename("in/log.1", "out/log"), 0);
  IS(write(before, "x", 1), 1);
  HEARD(fd, "");
  IS(rename("out/log", "in/back"), 0);
  IS(write(before, "x", 1), 1);
  IS(close(before), 0);
  HEARD(fd, "MODIFY back|CLOSE_WRITE back");
  IS(unlink("in/back"), 0);
  IS(rmdir("in"), 0);
  IS(rmdir("out"), 0);
  close(fd);
}

static void reading(void) {
  mkdir("in", 0755);
  int fd = listen_("in", IN_CREATE | IN_DELETE);
  FAILS(read(fd, buffer, sizeof buffer), EAGAIN);
  IS(readable(fd, 0), 0);
  put("in/a", "");
  put("in/a-longer-name-than-that", "");
  IS(readable(fd, 0), POLLIN);
  int unread = 0;
  IS(ioctl(fd, FIONREAD, &unread), 0);
  IS(unread, 16 + 16 + 16 + 32);
  FAILS(read(fd, buffer, 31), EINVAL);
  IS(read(fd, buffer, 32 + 47), 32);
  IS(describe(32), 1);
  IS(strcmp(seen, "CREATE a"), 0);
  FAILS(read(fd, buffer, 47), EINVAL);
  IS(read(fd, buffer, 48), 48);
  FAILS(read(fd, buffer, 48), EAGAIN);
  FAILS(write(fd, buffer, 48), EBADF);
  unlink("in/a");
  unlink("in/a-longer-name-than-that");
  hear(fd);
  close(fd);
}
static void later(void) {
  rest(30);
  put("in/late", "x");
  rest(30);
  unlink("in/late");
}
static void waiting(void) {
  int fd = inotify_init1(IN_CLOEXEC);
  IS(inotify_add_watch(fd, "in", IN_CREATE | IN_DELETE), 1);
  pid_t child = start(later);
  HEARD(fd, "CREATE late");
  IS(readable(fd, 5000), POLLIN);
  HEARD(fd, "DELETE late");
  IS(waitpid(child, 0, 0), child);
  child = start(later);
  int epoll = epoll_create1(0);
  struct epoll_event event = {.events = EPOLLIN | EPOLLET, .data.fd = fd};
  IS(epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &event), 0);
  IS(epoll_wait(epoll, &event, 1, 5000), 1);
  IS(epoll_wait(epoll, &event, 1, 5000), 1);
  HEARD(fd, "CREATE late|DELETE late");
  IS(epoll_wait(epoll, &event, 1, 0), 0);
  IS(waitpid(child, 0, 0), child);
  close(epoll);
  close(fd);
  IS(rmdir("in"), 0);
}

/* More than there is room for. The reader is told, after all that came before, and then hears again. */
static void too_many(void) {
  mkdir("in", 0755);
  int fd = listen_("in", IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO);
  put("in/a", "");
  enum { TURNS = 20000 };
  for (int turn = 0; turn < TURNS; turn += 2) {
    rename("in/a", "in/b");
    rename("in/b", "in/a");
  }
  int events = 0, overflows = 0, last = 0;
  uint32_t cookie = 0;
  for (ssize_t bytes; (bytes = read(fd, buffer, sizeof buffer)) > 0;)
    for (char *at = buffer; at < buffer + bytes; events++) {
      struct inotify_event *event = (struct inotify_event *)at;
      last = event->mask & IN_Q_OVERFLOW;
      if (last) overflows++, failed += event->wd != -1;
      if (event->mask & IN_MOVED_FROM) cookie = event->cookie;
      if (event->mask & IN_MOVED_TO && event->cookie != cookie) failed++, printf("BAD a pair is torn\n");
      at += sizeof *event + event->len;
    }
  IS(overflows, 1);
  IS(last != 0, 1);
  IS(events > 8000 && events < 2 * TURNS, 1);
  rename("in/a", "in/b");
  HEARD(fd, "FROM a|TO b");
  unlink("in/b");
  rmdir("in");
  close(fd);
}

#ifdef IN_RECURSIVE
/* One watch for a whole tree, with paths in place of names. Linux has nothing like it. */
static void trees(void) {
  mkdir("tree", 0755);
  mkdir("tree/a", 0755);
  mkdir("tree/a/b", 0755);
  mkdir("beside", 0755);
  int fd = listen_("tree", CHANGES | IN_RECURSIVE);
  put("tree/top", "x");
  put("tree/a/b/deep", "x");
  put("beside/not", "x");
  HEARD(fd, "CREATE top|MODIFY top|CREATE a/b/deep|MODIFY a/b/deep");
  IS(rename("tree/a", "tree/c"), 0);
  put("tree/c/b/deep", "y");
  HEARD(fd, "FROM/ a|TO/ c|MODIFY c/b/deep");
  /* A tree that comes in is watched from then on, and one that has gone no more. */
  IS(mkdir("beside/more", 0755), 0);
  IS(rename("beside/more", "tree/c/more"), 0);
  put("tree/c/more/file", "x");
  IS(rename("tree/c/b", "beside/b"), 0);
  put("beside/b/deep", "z");
  HEARD(fd, "TO/ c/more|CREATE c/more/file|MODIFY c/more/file|FROM/ c/b");
  /* An ordinary watch inside of it hears by itself. */
  IS(inotify_add_watch(fd, "tree/c", IN_CREATE), 2);
  put("tree/c/x", "");
  HEARD(fd, "2:CREATE x|CREATE c/x");
  IS(unlink("tree/c/x"), 0);
  IS(unlink("tree/c/more/file"), 0);
  IS(rmdir("tree/c/more"), 0);
  HEARD(fd, "DELETE c/x|DELETE c/more/file|DELETE/ c/more");
  IS(rmdir("tree/c"), 0);
  IS(unlink("tree/top"), 0);
  IS(rmdir("tree"), 0);
  HEARD(fd, "DELETE/ c|2:IGNORED|DELETE top|DELETE_SELF|IGNORED");
  IS(unlink("beside/b/deep"), 0);
  IS(rmdir("beside/b"), 0);
  IS(unlink("beside/not"), 0);
  IS(rmdir("beside"), 0);
  close(fd);
}
#endif

/* As many watches as a large project has directories. */
static void many(int count) {
  char name[64];
  int fd = inotify_init1(IN_NONBLOCK);
  mkdir("many", 0755);
  for (int i = 0; i < count; i++) {
    sprintf(name, "many/%d", i);
    mkdir(name, 0755);
    if (inotify_add_watch(fd, name, IN_CREATE | IN_DELETE) != i + 1) failed++, printf("BAD watch %d: %s\n", i, strerror(errno));
  }
  sprintf(name, "many/%d/x", count / 2);
  put(name, "");
  sprintf(seen, "%d:CREATE x", count / 2 + 1);
  char wanted[64];
  strcpy(wanted, seen);
  HEARD(fd, wanted);
  unlink(name);
  hear(fd);
  for (int i = 0; i < count; i += 2) IS(inotify_rm_watch(fd, i + 1), 0);
  while (hear(fd) > 0);
  for (int i = 0; i < count; i++) {
    sprintf(name, "many/%d", i);
    IS(rmdir(name), 0);
  }
  int left = 0;
  for (int n; (n = hear(fd)) > 0;) left += n;
  IS(left, count / 2);
  rmdir("many");
  close(fd);
}

/* Hears of all changes below a directory and does nothing with them, as a build tool that waits. Ends when the directory goes. */
static void follow(const char *top) {
  static char paths[4096][64];
  char path[64 + 256];
  int fd = inotify_init1(0);
  IS(inotify_add_watch(fd, top, CHANGES), 1);
  snprintf(paths[1], sizeof paths[1], "%s", top);
  for (ssize_t bytes; (bytes = read(fd, buffer, sizeof buffer)) > 0;)
    for (char *at = buffer; at < buffer + bytes; at += sizeof(struct inotify_event) + ((struct inotify_event *)at)->len) {
      struct inotify_event *event = (struct inotify_event *)at;
      if (event->mask & IN_IGNORED && event->wd == 1) return;
      if (!(event->mask & (IN_CREATE | IN_MOVED_TO)) || !(event->mask & IN_ISDIR)) continue;
      snprintf(path, sizeof path, "%s/%s", paths[event->wd % 4096], event->name);
      int wd = inotify_add_watch(fd, path, CHANGES);
      if (wd > 0) snprintf(paths[wd % 4096], sizeof paths[0], "%s", path);
    }
}
/* What one change costs. */
#define COST(what, count, ...) do { \
  double before_ = now(); \
  for (int i = 0; i < (count); i++) { __VA_ARGS__; } \
  printf(what ": %.3f us\n", (now() - before_) * 1e3 / (count)); \
} while (0)
static void costs(int count) {
  put("file", "x");
  int fd = open("file", O_RDWR);
  char byte;
  COST("read", count, pread(fd, &byte, 1, 0));
  COST("write", count, pwrite(fd, "x", 1, 0));
  COST("open and close", count, close(open("file", O_RDONLY)));
  COST("chmod", count, chmod("file", 0600 + i % 8));
  COST("rename", count, i % 2 ? rename("other", "file") : rename("file", "other"));
  COST("create and delete", count, close(open("new", O_CREAT | O_WRONLY, 0600)); unlink("new"));
  close(fd);
  unlink("file");
}

int main(int argc, char **argv) {
  char directory[] = "/tmp/watch-XXXXXX";
  if (argc > 1 && !strcmp(argv[1], "move")) return rename(argv[2], argv[3]);
  if (argc > 1 && !strcmp(argv[1], "follow")) return follow(argv[2]), 0;
  if (argc > 1 && !strcmp(argv[1], "show")) {
    /* Prints what happens below a directory until it is ended. For looking at a program. */
    int fd = inotify_init1(0);
    IS(inotify_add_watch(fd, argv[2], CHANGES | USES), 1);
    puts("watching"), fflush(stdout);
    while (hear(fd) > 0) puts(seen), fflush(stdout);
  }
  if (!mkdtemp(directory) || chdir(directory)) return perror(directory), 1;
  if (argc > 1 && !strcmp(argv[1], "costs")) return costs(atoi(argv[2]) & ~1), chdir("/"), rmdir(directory);
  names();
  uses();
  itself();
  masks();
  open_files();
  reading();
  waiting();
  too_many();
  many(1000);
#ifdef IN_RECURSIVE
  trees();
#endif
  chdir("/");
  IS(rmdir(directory), 0);
  return finish("watch");
}

/* What inotify tells of files, beyond what the kernel's own test of it looks at. */
#include "common.h"
#include "../../kernel/guests/terminals/inotify.h"
#include <limits.h>
#include <signal.h>
#include <sys/epoll.h>
#include <sys/uio.h>

#define CHANGES (IN_CREATE | IN_DELETE | IN_MODIFY | IN_ATTRIB | IN_MOVED_FROM | IN_MOVED_TO | IN_DELETE_SELF | IN_MOVE_SELF)
static char buffer[1 << 16] __attribute__((aligned(8)));

static const char *kind(uint32_t mask) {
  static const struct {
    uint32_t bit;
    const char *name;
  } known[] = {
      {IN_CREATE, "create"},     {IN_DELETE, "delete"},       {IN_MODIFY, "modify"},   {IN_ATTRIB, "attributes"},
      {IN_MOVED_FROM, "from"},   {IN_MOVED_TO, "to"},         {IN_CLOSE_WRITE, "close"}, {IN_DELETE_SELF, "gone"},
      {IN_MOVE_SELF, "moved"},   {IN_IGNORED, "end"},         {IN_Q_OVERFLOW, "too many"},
  };
  for (size_t at = 0; at < sizeof known / sizeof *known; at++)
    if (mask & known[at].bit) return known[at].name;
  return "?";
}
static int new_watcher(void) { return sure(inotify_init1(IN_NONBLOCK), "inotify_init1"); }
static int watch(int fd, const char *path, uint32_t mask) { return sure(inotify_add_watch(fd, path, mask), "inotify_add_watch"); }

/* Calls `each` for all that has come. */
static int hear_all(int fd, void (*each)(const struct inotify_event *)) {
  int count = 0;
  for (ssize_t bytes; (bytes = read(fd, buffer, sizeof buffer)) > 0;)
    for (char *at = buffer; at < buffer + bytes; count++) {
      const struct inotify_event *event = (const struct inotify_event *)at;
      each(event);
      at += sizeof *event + event->len;
    }
  return count;
}
static void print_event(const struct inotify_event *event) {
  printf(" %d %s%s%s;", event->wd, kind(event->mask), event->len ? " " : "", event->len ? event->name : "");
}
static void heard(const char *when, int fd) {
  printf("%s:", when);
  if (hear_all(fd, print_event) == 0) printf(" nothing");
  puts("");
}

static void append(const char *path, const char *text) {
  int fd = sure(open(path, O_WRONLY | O_CREAT | O_APPEND, 0644), path);
  put(fd, text);
  close(fd);
}

/* A watch of a file follows the file, by whatever name it is written. A watch of a directory knows its names. */
static void names_of_one(void) {
  mkdir("in", 0755);
  mkdir("out", 0755);
  append("in/a", "x");
  link("in/a", "out/b");
  int file = new_watcher(), directory = new_watcher(), other = new_watcher();
  watch(file, "in/a", CHANGES);
  watch(directory, "in", CHANGES);
  watch(other, "out", CHANGES);
  append("out/b", "y");
  heard("written by the other name, the file", file);
  heard("  its first directory", directory);
  heard("  its second directory", other);
  rename("in/a", "in/c");
  append("in/c", "z");
  heard("moved and written, the file", file);
  heard("  its first directory", directory);
  heard("  its second directory", other);
  truncate("out/b", 1);
  chmod("out/b", 0600);
  heard("cut and changed, the file", file);
  heard("  its second directory", other);
  unlink("in/c");
  unlink("out/b");
  heard("without a name, the file", file);
}

/* A file with two names that was open before anybody watched. What a descriptor does has the name that it was opened by. */
static void opened_before(void) {
  mkdir("in", 0755);
  mkdir("out", 0755);
  append("in/a", "x");
  link("in/a", "out/b");
  int first = sure(open("in/a", O_WRONLY), "open"), second = sure(open("out/b", O_WRONLY), "open");
  int directory = new_watcher(), other = new_watcher();
  watch(directory, "in", CHANGES);
  watch(other, "out", CHANGES);
  put(first, "1");
  heard("by the first name, its directory", directory);
  heard("  the other one", other);
  put(second, "2");
  heard("by the second name, the first directory", directory);
  heard("  the other one", other);
}

/* A write before a move has the old name, and one after it the new one, also when nobody reads in between. */
static void name_at_the_time(void) {
  mkdir("in", 0755);
  mkdir("in/a", 0755);
  append("in/a/old", "x");
  int fd = new_watcher();
  watch(fd, "in/a", CHANGES);
  int file = sure(open("in/a/old", O_WRONLY), "open");
  put(file, "1");
  rename("in/a/old", "in/a/new");
  put(file, "2");
  rename("in/a", "in/b");
  put(file, "3");
  append("in/b/new", "4");
  heard("all in one", fd);
}

/* A file without a name takes no new watch, but the one that it has goes on until it is closed. */
static void without_a_name(void) {
  append("file", "x");
  int fd = new_watcher(), file = sure(open("file", O_WRONLY), "open");
  watch(fd, "file", CHANGES);
  unlink("file");
  put(file, "y");
  heard("unlinked and written", fd);
  printf("a new watch: %s\n", inotify_add_watch(fd, "file", CHANGES) < 0 ? error_name(errno) : "it works");
  put(file, "z");
  heard("written again", fd);
  close(file);
  heard("closed", fd);
}

/* Two processes change files one after the other. The watch tells it in the same order. */
static void two_processes(void) {
  enum { TURNS = 40 };
  int go[2], done[2];
  mkdir("in", 0755);
  sure(pipe(go), "pipe");
  sure(pipe(done), "pipe");
  int fd = new_watcher();
  watch(fd, "in", IN_CREATE);
  pid_t child = checked(fork());
  if (child == 0) {
    close(go[1]);
    for (char name[] = "in/A"; hear(go[0]) != 0; name[3]++, tell(done[1], 'd')) append(name, "x");
    _exit(0);
  }
  for (char name[] = "in/a"; name[3] < 'a' + TURNS / 2; name[3]++) {
    append(name, "x");
    tell(go[1], 'g');
    hear(done[0]);
  }
  close(go[1]);
  heard("in turns", fd);
  printf("%s\n", news_of(child));
}

/* A process that waits for a change gets it from another one, and one that is killed while it waits leaves nothing. */
static void waiter(int ready_, const char *name) {
  int fd = sure(inotify_init1(0), "inotify_init1");
  watch(fd, "in", IN_CREATE);
  tell(ready_, 'r');
  ssize_t bytes = read(fd, buffer, sizeof buffer);
  printf("%s hears of %s\n", name, bytes > 0 ? ((struct inotify_event *)buffer)->name : "nothing");
  _exit(0);
}
static void waiters(void) {
  int up[2];
  mkdir("in", 0755);
  sure(pipe(up), "pipe");
  pid_t first = checked(fork());
  if (first == 0) waiter(up[1], "the first one");
  pid_t second = checked(fork());
  if (second == 0) waiter(up[1], "the second one");
  hear(up[0]);
  hear(up[0]);
  rest(AT_REST_MS);
  send_to(second, SIGKILL);
  printf("%s\n", news_of(second));
  append("in/file", "x");
  printf("%s\n", news_of(first));
}

/* One name is made and removed again and again, and each time it is told. */
static int wrong, count;
static void one_of_two(const struct inotify_event *event) {
  wrong += (event->mask & (count++ % 2 ? IN_DELETE : IN_CREATE)) == 0 || strcmp(event->name, "name") != 0;
}
static void one_name(void) {
  enum { TURNS = 5000, TOGETHER = 50 };
  mkdir("in", 0755);
  int fd = new_watcher();
  watch(fd, "in", IN_CREATE | IN_DELETE);
  for (int turn = 1; turn <= TURNS; turn++) {
    close(sure(open("in/name", O_CREAT | O_EXCL | O_WRONLY, 0600), "open"));
    unlink("in/name");
    if (turn % TOGETHER == 0) hear_all(fd, one_of_two);
  }
  printf("%d events, wrong %d\n", count, wrong);
}

/* Names come as they are, whatever their bytes. */
static void print_bytes(const struct inotify_event *event) {
  printf(" %s %zu bytes", kind(event->mask), strlen(event->name));
  if (strlen(event->name) > 16) return;
  for (const char *at = event->name; *at; at++) printf(" %02x", (unsigned char)*at);
}
static void try_name(int fd, const char *what, const char *name) {
  char path[600];
  snprintf(path, sizeof path, "in/%s", name);
  int file = open(path, O_CREAT | O_WRONLY, 0600);
  printf("%s: %s,", what, file < 0 ? error_name(errno) : "made");
  close(file);
  if (hear_all(fd, print_bytes) == 0) printf(" nothing");
  puts("");
}
static void all_names(void) {
  char long_name[300];
  mkdir("in", 0755);
  int fd = new_watcher();
  watch(fd, "in", IN_CREATE);
  try_name(fd, "letters of two to four bytes", "\xc3\xa9\xe4\xb8\xad\xf0\x9f\x98\x80");
  try_name(fd, "a mark at the start", "\xef\xbb\xbfx");
  try_name(fd, "a line and a space", " \n\t");
  /* 85 times three bytes are the 255 that a name can have. */
  for (int at = 0; at < 86; at++) memcpy(long_name + 3 * at, "\xe4\xb8\xad", 3);
  long_name[255] = 0;
  try_name(fd, "as long as can be", long_name);
  long_name[255] = 'x';
  long_name[256] = 0;
  try_name(fd, "one byte more", long_name);
}
static void raw_names(void) {
  mkdir("in", 0755);
  int fd = new_watcher();
  watch(fd, "in", IN_CREATE);
  try_name(fd, "no text", "\xff\xfe\x80");
}

/* A directory so deep that only a relative path leads there. */
static void deep(void) {
  enum { LEVELS = 40, EACH = 200 };
  static char name[EACH + 1];
  memset(name, 'd', EACH);
  for (int level = 0; level < LEVELS; level++) {
    sure(mkdir(name, 0755), "mkdir");
    sure(chdir(name), "chdir");
  }
  int fd = new_watcher();
  watch(fd, ".", IN_CREATE | IN_MODIFY);
  append("file", "x");
  heard("deeper than PATH_MAX", fd);
}

/* Looking whether something is there takes nothing away. */
static void looking(void) {
  mkdir("in", 0755);
  int fd = new_watcher(), events = sure(epoll_create1(0), "epoll_create1");
  struct epoll_event event = {.events = EPOLLIN};
  watch(fd, "in", IN_CREATE);
  epoll_ctl(events, EPOLL_CTL_ADD, fd, &event);
  printf("idle: %d %d\n", ready(fd, POLLIN, 0) != 0, epoll_wait(events, &event, 1, 0));
  append("in/a", "x");
  append("in/b", "x");
  for (int turn = 0; turn < 2; turn++) printf("two there: %d %d\n", ready(fd, POLLIN, 0) != 0, epoll_wait(events, &event, 1, 0));
  printf("no room for one: %s\n", read(fd, buffer, sizeof(struct inotify_event)) < 0 ? error_name(errno) : "it reads");
  ssize_t bytes = read(fd, buffer, sizeof(struct inotify_event) + 16);
  printf("one is read: %d, still ready: %d %d\n", bytes == sizeof(struct inotify_event) + 16, ready(fd, POLLIN, 0) != 0,
         epoll_wait(events, &event, 1, 0));
  append("in/c", "x");
  heard("the others", fd);
  printf("then: %d %d\n", ready(fd, POLLIN, 0) != 0, epoll_wait(events, &event, 1, 0));
}

/* What can't be watched is refused, and the watch that is there goes on. */
static void refuse(const char *what, int result) { printf("%s: %s\n", what, result < 0 ? error_name(errno) : "it works"); }
static void refused(void) {
  mkdir("in", 0755);
  append("file", "x");
  int fd = new_watcher(), file = sure(open("file", O_RDONLY), "open");
  watch(fd, "in", IN_CREATE);
  refuse("no descriptor", inotify_add_watch(77, "in", IN_CREATE));
  refuse("another kind", inotify_add_watch(file, "in", IN_CREATE));
  refuse("no such file", inotify_add_watch(fd, "none", IN_CREATE));
  refuse("nothing to hear", inotify_add_watch(fd, "in", 0));
  refuse("a file as a directory", inotify_add_watch(fd, "file", IN_CREATE | IN_ONLYDIR));
  refuse("no such watch", inotify_rm_watch(fd, 77));
  append("in/file", "x");
  heard("the watch", fd);
}

/* A watch may name no change at all, but not nothing, and no bit that nobody knows. */
static void masks(void) {
  enum { UNKNOWN = 0x1000 };
  mkdir("in", 0755);
  int fd = new_watcher();
  refuse("only once", inotify_add_watch(fd, "in", IN_ONESHOT));
  refuse("only of directories", inotify_add_watch(fd, "in", IN_ISDIR));
  refuse("only that nothing is mounted any more", inotify_add_watch(fd, "in", IN_UNMOUNT));
  refuse("only a directory", inotify_add_watch(fd, "in", IN_ONLYDIR));
  refuse("a bit that nobody knows", inotify_add_watch(fd, "in", UNKNOWN));
  refuse("the same with a change", inotify_add_watch(fd, "in", UNKNOWN | IN_CREATE));
  refuse("nothing, with no descriptor", inotify_add_watch(77, "in", 0));
  refuse("add and create, with no descriptor", inotify_add_watch(77, "in", CHANGES | IN_MASK_ADD | IN_MASK_CREATE));
  append("in/file", "x");
  unlink("in/file");
  heard("changes that nobody asked for", fd);
  rmdir("in");
  heard("the directory goes", fd);
}

/* `read` for no bytes says whether there is something to tell. `readv` for nothing asks nobody. */
static void for_nothing(void) {
  struct iovec empty[2] = {{buffer, 0}, {buffer, 0}};
  mkdir("in", 0755);
  int fd = new_watcher();
  watch(fd, "in", IN_CREATE);
  refuse("nothing is there", read(fd, buffer, 0));
  append("in/file", "x");
  refuse("something is there", read(fd, buffer, 0));
  refuse("two empty pieces", readv(fd, empty, 2));
  heard("it is still there", fd);
}

/* A file that has lost its name goes on telling the directory where it was, unless a watch is only for files that are there. */
static void without_name(int is_written) {
  enum { ALL = CHANGES | IN_CLOSE_WRITE };
  mkdir("in", 0755);
  append("in/a", "x");
  append("in/b", "x");
  append("new", "x");
  int all = new_watcher(), there = new_watcher(), itself = new_watcher();
  int a = sure(open("in/a", O_WRONLY), "open"), b = sure(open("in/b", O_WRONLY), "open");
  watch(all, "in", ALL);
  watch(there, "in", ALL | IN_EXCL_UNLINK);
  watch(itself, "in/a", ALL | IN_EXCL_UNLINK);
#define ALL_HEARD(when) heard(when, all), heard("  only of files that are there", there), heard("  the file", itself)
  unlink("in/a");
  rename("new", "in/b");
  ALL_HEARD("one goes and another one is replaced");
  if (is_written) {
    put(a, "1");
    put(b, "2");
    put(a, "3");
    ALL_HEARD("written");
    return;
  }
  fchmod(a, 0600);
  ALL_HEARD("changed");
  ftruncate(b, 0);
  ALL_HEARD("cut");
  close(a);
  close(b);
  ALL_HEARD("closed");
#undef ALL_HEARD
}
static void still_written(void) { without_name(1); }
static void still_open(void) { without_name(0); }

/* A change reaches each watch that it is about, once, and no other one. */
static void who_hears(void) {
  enum { DIRECTORIES = 3 };
  static const char *const names[DIRECTORIES] = {"a", "b", "c"};
  int each[DIRECTORIES], all = new_watcher(), file = new_watcher();
  for (int at = 0; at < DIRECTORIES; at++) {
    mkdir(names[at], 0755);
    each[at] = new_watcher();
    watch(each[at], names[at], CHANGES);
    watch(all, names[at], CHANGES);
  }
  append("a/one", "1");
  append("b/two", "2");
  watch(file, "a/one", CHANGES);
  rename("a/one", "b/two");
  mkdir("c/more", 0755);
  chmod("c", 0700);
  for (int at = 0; at < DIRECTORIES; at++) heard(names[at], each[at]);
  heard("the file", file);
  heard("one watcher of all", all);
}

/* Many watches in several processes. When one of them ends, only its own go. */
static int same;
static void is_file(const struct inotify_event *event) { same += event->mask & IN_CREATE && !strcmp(event->name, "file"); }
static void many_processes(void) {
  enum { CHILDREN = 4, EACH = 200 };
  int go[CHILDREN][2], done[2], numbers[CHILDREN];
  char name[16];
  sure(pipe(done), "pipe");
  for (int at = 0; at < EACH; at++) {
    snprintf(name, sizeof name, "d%d", at);
    mkdir(name, 0755);
  }
  for (int who = 0; who < CHILDREN; who++) {
    sure(pipe(go[who]), "pipe");
    pid_t child = checked(fork());
    if (child != 0) {
      numbers[who] = child;
      continue;
    }
    int fd = new_watcher();
    for (int at = 0; at < EACH; at++) {
      snprintf(name, sizeof name, "d%d", at);
      watch(fd, name, IN_CREATE);
    }
    tell(done[1], 'r');
    hear(go[who][0]);
    hear_all(fd, is_file);
    _exit(same == EACH ? 0 : 1);
  }
  for (int who = 0; who < CHILDREN; who++) hear(done[0]);
  tell(go[0][1], 'g');
  printf("before there is anything: %s\n", news_of(numbers[0]));
  for (int at = 0; at < EACH; at++) {
    snprintf(name, sizeof name, "d%d/file", at);
    append(name, "x");
  }
  for (int who = 1; who < CHILDREN; who++) {
    tell(go[who][1], 'g');
    printf("all of them: %s\n", news_of(numbers[who]));
  }
}

/* A watch among thousands of others for the same few files, which are made again and again. */
static void many_files(void) {
  enum { FILES = 3000, TURNS = 200 };
  char name[16];
  int others = new_watcher(), heard_right = 0;
  for (int at = 0; at < FILES; at++) {
    snprintf(name, sizeof name, "f%d", at);
    close(sure(open(name, O_CREAT | O_WRONLY, 0600), "open"));
    watch(others, name, IN_MODIFY);
  }
  for (int turn = 0; turn < TURNS; turn++) {
    int fd = new_watcher();
    snprintf(name, sizeof name, "f%d", turn % 5);
    watch(fd, name, IN_MODIFY);
    append(name, "x");
    ssize_t bytes = read(fd, buffer, sizeof buffer);
    heard_right += bytes == sizeof(struct inotify_event) && ((struct inotify_event *)buffer)->mask == IN_MODIFY;
    close(fd);
  }
  printf("%d of %d\n", heard_right, TURNS);
}

/* The one that doesn't read misses something and is told so. The others miss nothing, and a new one begins clean. */
static int creates, overflows, last_overflows;
static void count_events(const struct inotify_event *event) {
  last_overflows = (event->mask & IN_Q_OVERFLOW) != 0;
  overflows += last_overflows;
  creates += (event->mask & (IN_CREATE | IN_DELETE)) != 0;
}
static void count_all(const char *who, int fd, int wanted) {
  creates = overflows = last_overflows = 0;
  hear_all(fd, count_events);
  printf("%s: all %d, told of too many %d, at the end %d\n", who, creates == wanted, overflows, last_overflows);
}
static void slow_and_fast(void) {
  enum { TURNS = 20000 };
  mkdir("in", 0755);
  int slow = new_watcher(), fast = new_watcher(), failed = 0;
  watch(slow, "in", IN_CREATE | IN_DELETE);
  watch(fast, "in", IN_CREATE | IN_DELETE);
  creates = overflows = 0;
  for (int turn = 0; turn < TURNS; turn++) {
    int fd = open("in/file", O_CREAT | O_EXCL | O_WRONLY, 0600);
    failed += fd < 0 || close(fd) != 0 || unlink("in/file") != 0;
    if (turn % 100 == 99) hear_all(fast, count_events);
  }
  printf("calls that failed: %d\n", failed);
  printf("the fast one: all %d, told of too many %d\n", creates == 2 * TURNS, overflows);
  int fresh = new_watcher();
  watch(fresh, "in", IN_CREATE | IN_DELETE);
  count_all("the slow one", slow, 2 * TURNS);
  heard("a new one", fresh);
  append("in/file", "x");
  heard("a new one", fresh);
  heard("the slow one", slow);
}

/* One watch for a whole tree, with a path of thousands of bytes in place of a name. */
#ifdef IN_RECURSIVE
static void whole_tree(void) {
  enum { EACH = 200, LEVELS = 15 };
  static char name[EACH + 1], path[PATH_MAX];
  size_t length = 0;
  mkdir("tree", 0755);
  int fd = new_watcher();
  watch(fd, "tree", CHANGES | IN_RECURSIVE);
  chdir("tree");
  memset(name, 'd', EACH);
  for (int level = 0; level < LEVELS; level++) {
    sure(mkdir(name, 0755), "mkdir");
    sure(chdir(name), "chdir");
    length += snprintf(path + length, sizeof path - length, "%s/", name);
  }
  hear_all(fd, count_events);
  snprintf(path + length, sizeof path - length, "file");
  close(sure(open("file", O_CREAT | O_WRONLY, 0600), "open"));
  read(fd, buffer, sizeof buffer);
  const struct inotify_event *event = (const struct inotify_event *)buffer;
  printf("a path of %zu bytes: %d\n", strlen(path), strcmp(event->name, path) == 0);
}
/* A directory that comes, moves or goes with all that is in it. */
static void moved_tree(void) {
  mkdir("tree", 0755);
  mkdir("tree/a", 0755);
  mkdir("tree/a/deep", 0755);
  append("tree/a/deep/file", "1");
  int fd = new_watcher();
  watch(fd, "tree", IN_MODIFY | IN_RECURSIVE);
  append("tree/a/deep/file", "2");
  heard("before", fd);
  rename("tree/a", "tree/b");
  append("tree/b/deep/file", "3");
  heard("moved", fd);
  rename("tree/b", "outside");
  append("outside/deep/file", "4");
  heard("outside", fd);
  rename("outside", "tree/c");
  append("tree/c/deep/file", "5");
  heard("back again", fd);
}
#else
static void whole_tree(void) { puts("no watch for a tree"); }
static void moved_tree(void) { whole_tree(); }
#endif

int main(int count_, char **args) {
  static const struct scene scenes[] = {
      {"names-of-one", names_of_one},
      {"opened-before", opened_before},
      {"name-at-the-time", name_at_the_time},
      {"without-a-name", without_a_name},
      {"two-processes", two_processes},
      {"waiters", waiters},
      {"one-name", one_name},
      {"all-names", all_names},
      {"raw-names", raw_names},
      {"deep", deep},
      {"looking", looking},
      {"who-hears", who_hears},
      {"many-processes", many_processes},
      {"many-files", many_files},
      {"slow-and-fast", slow_and_fast},
      {"whole-tree", whole_tree},
      {"moved-tree", moved_tree},
      {"refused", refused},
      {"masks", masks},
      {"for-nothing", for_nothing},
      {"still-written", still_written},
      {"still-open", still_open},
  };
  begin();
  return PLAY(scenes, args[1]);
}

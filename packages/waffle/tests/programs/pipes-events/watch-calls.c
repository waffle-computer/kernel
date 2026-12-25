/* The calls of `sys/inotify.h` as the C library gives them. `watches.c` has what the events say. */
#include "common.h"
#include <sys/inotify.h>

#define CHANGES (IN_CREATE | IN_MODIFY | IN_MOVED_FROM | IN_MOVED_TO | IN_DELETE)
#define NO_FD 99

static const char *kind(uint32_t mask) {
  switch (mask) {
    case IN_CREATE: return "create";
    case IN_MODIFY: return "modify";
    case IN_MOVED_FROM: return "from";
    case IN_MOVED_TO: return "to";
    case IN_DELETE: return "delete";
    case IN_IGNORED: return "ignored";
    case IN_CREATE | IN_ISDIR: return "create folder";
  }
  return "?";
}

/* All that has come, or why nothing has. */
static void heard(const char *when, int fd) {
  static char buffer[4096] __attribute__((aligned(__alignof__(struct inotify_event))));
  static uint32_t moved;
  ssize_t bytes = read(fd, buffer, sizeof buffer);
  printf("%s:", when);
  if (bytes < 0) printf(" %s", error_name(errno));
  for (char *at = buffer; at < buffer + bytes;) {
    const struct inotify_event *event = (const struct inotify_event *)at;
    printf(" %s", kind(event->mask));
    if (event->len > 0) printf(" %s", event->name);
    if (event->mask == IN_MOVED_FROM) moved = event->cookie;
    if (event->mask == IN_MOVED_TO) printf(event->cookie != 0 && event->cookie == moved ? " (a pair)" : " (no pair)");
    printf(";");
    at += sizeof *event + event->len;
  }
  puts("");
}

static void write_to(const char *path, int flags) {
  int fd = sure(open(path, O_WRONLY | flags, 0644), path);
  put(fd, "text");
  close(fd);
}

static void changes(void) {
  sure(mkdir("in", 0755), "mkdir");
  int fd = sure(inotify_init1(IN_NONBLOCK), "inotify_init1");
  int watch = sure(inotify_add_watch(fd, "in", CHANGES), "inotify_add_watch");
  heard("nothing done", fd);
  write_to("in/a", O_CREAT);
  heard("made and written", fd);
  write_to("in/a", O_APPEND);
  heard("changed", fd);
  sure(rename("in/a", "in/b"), "rename");
  heard("renamed", fd);
  sure(unlink("in/b"), "unlink");
  heard("removed", fd);
  printf("the watch ends: %d\n", inotify_rm_watch(fd, watch));
  heard("the end", fd);
  write_to("in/c", O_CREAT);
  heard("made afterwards", fd);
}

/* A path from the folder that the program went to, and from the one above. */
static void folders(void) {
  sure(mkdir("one", 0755), "mkdir");
  sure(mkdir("two", 0755), "mkdir");
  sure(chdir("one"), "chdir");
  int fd = sure(inotify_init1(IN_NONBLOCK), "inotify_init1");
  sure(inotify_add_watch(fd, ".", CHANGES), "watch .");
  sure(mkdir("here", 0755), "mkdir");
  heard("here", fd);
  sure(inotify_add_watch(fd, "../two", CHANGES), "watch ../two");
  sure(mkdir("../two/there", 0755), "mkdir");
  heard("there", fd);
}

static void flags_of(const char *how, int fd) {
  sure(fd, how);
  int closes = (sure(fcntl(fd, F_GETFD), "F_GETFD") & FD_CLOEXEC) != 0;
  int waits = (sure(fcntl(fd, F_GETFL), "F_GETFL") & O_NONBLOCK) == 0;
  printf("%s: %s, %s\n", how, closes ? "closed by exec" : "kept by exec", waits ? "waits" : "does not wait");
  close(fd);
}

static void flags(void) {
  flags_of("inotify_init", inotify_init());
  flags_of("no flags", inotify_init1(0));
  flags_of("IN_CLOEXEC", inotify_init1(IN_CLOEXEC));
  flags_of("IN_NONBLOCK", inotify_init1(IN_NONBLOCK));
  flags_of("both", inotify_init1(IN_CLOEXEC | IN_NONBLOCK));
}

static void answer(const char *what, int result) { printf("%s: %s\n", what, result < 0 ? error_name(errno) : "taken"); }

static void refusals(void) {
  char long_name[300], long_path[5000];
  memset(long_name, 'n', sizeof long_name - 1);
  long_name[sizeof long_name - 1] = '\0';
  for (size_t at = 0; at < sizeof long_path - 1; at++) long_path[at] = at % 2 ? '/' : '.';
  long_path[sizeof long_path - 1] = '\0';
  sure(mkdir("in", 0755), "mkdir");
  write_to("file", O_CREAT);
  sure(symlink("in", "link"), "symlink");
  int fd = sure(inotify_init1(IN_NONBLOCK), "inotify_init1");
  int file = sure(open("file", O_RDONLY), "file");
  char byte;
  answer("unknown flags", inotify_init1(1));
  answer("no descriptor", inotify_add_watch(NO_FD, "in", CHANGES));
  answer("a descriptor of a file", inotify_add_watch(file, "in", CHANGES));
  answer("no events", inotify_add_watch(fd, "in", 0));
  answer("add and create", inotify_add_watch(fd, "in", CHANGES | IN_MASK_ADD | IN_MASK_CREATE));
  answer("no path", inotify_add_watch(fd, NULL, CHANGES));
  answer("an empty path", inotify_add_watch(fd, "", CHANGES));
  answer("no such file", inotify_add_watch(fd, "nothing", CHANGES));
  answer("below a file", inotify_add_watch(fd, "file/in", CHANGES));
  answer("a long name", inotify_add_watch(fd, long_name, CHANGES));
  answer("a long path", inotify_add_watch(fd, long_path, CHANGES));
  answer("a file for a folder", inotify_add_watch(fd, "file", CHANGES | IN_ONLYDIR));
  answer("a link for a folder", inotify_add_watch(fd, "link", CHANGES | IN_ONLYDIR | IN_DONT_FOLLOW));
  int watch = inotify_add_watch(fd, "in", CHANGES | IN_ONLYDIR);
  answer("a folder", watch);
  printf("the same by its link: %s\n", inotify_add_watch(fd, "link", CHANGES) == watch ? "the same watch" : "another watch");
  answer("a second one", inotify_add_watch(fd, "in", CHANGES | IN_MASK_CREATE));
  answer("ends with no descriptor", inotify_rm_watch(NO_FD, watch));
  answer("ends with a descriptor of a file", inotify_rm_watch(file, watch));
  answer("ends an unknown watch", inotify_rm_watch(fd, watch + 1));
  answer("ends", inotify_rm_watch(fd, watch));
  answer("ends again", inotify_rm_watch(fd, watch));
  char small[sizeof(struct inotify_event) - 1];
  answer("a small buffer", read(fd, small, sizeof small));
  answer("a write", write(fd, &byte, 0));
}

int main(int count, char **words) {
  static const struct scene scenes[] = {
      {"changes", changes}, {"folders", folders}, {"flags", flags}, {"refusals", refusals}};
  begin();
  return PLAY(scenes, count > 1 ? words[1] : NULL);
}

/* What the links in `/proc/self/fd` say of each kind of descriptor, and the names in `/dev` that lead there. */
#include "common.h"
#include <signal.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/mman.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/timerfd.h>

static const char *link_of(const char *name) {
  static char text[256];
  ssize_t count = readlink(name, text, sizeof text - 1);
  if (count < 0) return error_name(errno);
  text[count] = 0;
  return text;
}
static const char *name_of(int fd) {
  static char name[40];
  snprintf(name, sizeof name, "/proc/self/fd/%d", fd);
  return name;
}
static int is_same(const struct stat *one, const struct stat *other) {
  return one->st_dev == other->st_dev && one->st_ino == other->st_ino;
}
/* Whether a name leads to what the descriptor has. */
static int leads_to(const char *name, int fd) {
  struct stat by_name, by_fd;
  return stat(name, &by_name) == 0 && fstat(fd, &by_fd) == 0 && is_same(&by_name, &by_fd);
}
static void show(const char *what, int fd) {
  need(fd, what);
  printf("%s: %s\n", what, link_of(name_of(fd)));
}
/* The text of a pipe or socket has its inode. */
static int has_inode(const char *kind, int fd) {
  char wanted[64];
  struct stat about;
  need(fstat(fd, &about), kind);
  snprintf(wanted, sizeof wanted, "%s:[%llu]", kind, (unsigned long long)about.st_ino);
  return about.st_ino != 0 && strcmp(link_of(name_of(fd)), wanted) == 0;
}
static void kinds(void) {
  int ends[2], sockets[2];
  struct stat one, other;
  need(pipe(ends), "pipe");
  need(socketpair(AF_UNIX, SOCK_STREAM, 0, sockets), "socketpair");
  printf("both ends of a pipe say its inode: %d %d\n", has_inode("pipe", ends[0]), has_inode("pipe", ends[1]));
  fstat(ends[0], &one);
  fstat(ends[1], &other);
  printf("and it is the same: %d\n", is_same(&one, &other));
  printf("both sockets say theirs: %d %d\n", has_inode("socket", sockets[0]), has_inode("socket", sockets[1]));
  fstat(sockets[0], &one);
  fstat(sockets[1], &other);
  printf("and it is another: %d\n", !is_same(&one, &other));

  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  show("eventfd", eventfd(0, 0));
  show("timerfd", timerfd_create(CLOCK_MONOTONIC, 0));
  show("signalfd", signalfd(-1, &set, 0));
  show("epoll", epoll_create1(0));
}
static void files(void) {
  make("file", "file");
  make("gone", "gone");
  need(mkdir("folder", 0755), "folder");
  int file = open("file", O_RDONLY), folder = open("folder", O_RDONLY), gone = open("gone", O_RDONLY);
  need(unlink("gone"), "unlink");
  show("/dev/null", open("/dev/null", O_RDWR));
  show("/dev/zero", open("/dev/zero", O_RDONLY));
  show("a file", file);
  show("a folder", folder);
  printf("they lead there: %d %d\n", leads_to("/work/file", file), leads_to("/work/folder", folder));
  need(rename("file", "moved"), "rename");
  show("the file with a new name", file);
  const char *text = link_of(name_of(gone));
  size_t length = strlen(text);
  printf("an unlinked file ends with (deleted): %d\n", length > 9 && strcmp(text + length - 9, "(deleted)") == 0);
}
static void in_memory(void) {
  show("memfd", memfd_create("probe", 0));
  /* Names are bytes, and these are no text. */
  int fd = need(memfd_create("\xef\xbb\xbf\xff\xfe", 0), "memfd_create");
  const char *link = link_of(name_of(dup(fd)));
  printf("a name that is no text stays as it is: %d\n", strcmp(link, "/memfd:\xef\xbb\xbf\xff\xfe (deleted)") == 0);
}
/* The child has a terminal of its own, and tells what `look_at` finds. */
static void with_terminal(void (*look_at)(const char *name, int slave)) {
  int master = need(posix_openpt(O_RDWR | O_NOCTTY), "posix_openpt");
  char name[64];
  need(grantpt(master), "grantpt");
  need(unlockpt(master), "unlockpt");
  const char *slave_name = ptsname(master);
  if (!slave_name) give_up("ptsname");
  snprintf(name, sizeof name, "%s", slave_name);
  pid_t child = checked(fork());
  if (child == 0) {
    need(setsid(), "setsid");
    int slave = need(open(name, O_RDWR), name);
    look_at(name, slave);
    _exit(0);
  }
  printf("%s\n", news_of(child, 0));
  int length = strlen(link_of(name_of(master)));
  printf("the other side says ptmx: %d\n", length > 4 && strcmp(link_of(name_of(master)) + length - 4, "ptmx") == 0);
}
static void says_name(const char *name, int slave) {
  printf("the terminal says its name: %d\n", strcmp(link_of(name_of(slave)), name) == 0);
}
static void leads_back(const char *name, int slave) {
  int own = need(open("/dev/tty", O_RDWR), "/dev/tty");
  printf("the name leads to the terminal: %d\n", leads_to(name, slave));
  printf("the own one: %s\n", link_of(name_of(own)));
}
static void terminals(void) { with_terminal(says_name); }
static void own_terminal(void) { with_terminal(leads_back); }
static void process(void) {
  char name[40];
  printf("the current folder: %s\n", link_of("/proc/self/cwd"));
  printf("the root: %s\n", link_of("/proc/self/root"));
  need(chdir("/tmp"), "chdir");
  snprintf(name, sizeof name, "/proc/%d/cwd", (int)getpid());
  printf("after chdir: %s\n", link_of(name));
}
static const char *type_of(const struct stat *about) {
  if (S_ISLNK(about->st_mode)) return "a link";
  return S_ISDIR(about->st_mode) ? "a folder" : "something else";
}
static void types(const char *name) {
  struct stat about;
  int result = lstat(name, &about);
  printf("%s: %s, ", name, result < 0 ? error_name(errno) : type_of(&about));
  result = stat(name, &about);
  printf("which leads to %s", result < 0 ? error_name(errno) : type_of(&about));
  printf(", as %s\n", link_of(name));
}
static void names(void) {
  char by_dev[32], by_link[] = "link";
  make("file", "file");
  int file = need(open("file", O_RDWR), "file");
  snprintf(by_dev, sizeof by_dev, "/dev/fd/%d", file);
  types("/dev/fd");
  static const char *const STANDARD[] = {"/dev/stdin", "/dev/stdout", "/dev/stderr"};
  for (int fd = 0; fd < 3; fd++) {
    printf("%s: %s, ", STANDARD[fd], link_of(STANDARD[fd]));
    printf("leads there: %d\n", leads_to(STANDARD[fd], fd));
  }
  say("access of /dev/stdout", access("/dev/stdout", W_OK));
  say("access of /dev/null", access("/dev/null", R_OK | W_OK));
  need(symlink(by_dev, by_link), "symlink");
  const char *all[] = {by_dev, name_of(file), by_link};
  static const char *const SAID[] = {"/dev/fd/N", "/proc/self/fd/N", "a link to it"};
  for (int each = 0; each < 3; each++) {
    struct stat about;
    lstat(all[each], &about);
    int fd = open(all[each], O_RDWR);
    printf("%s: %s, leads there: %d, ", SAID[each], type_of(&about), leads_to(all[each], file));
    printf("access %s, ", said(access(all[each], R_OK | W_OK)));
    printf("opens it: %d\n", fd >= 0 && leads_to("file", fd));
    close(fd);
  }
  printf("they say: %s\n", link_of(by_dev));
}

/* A descriptor that is open on a link itself. Its name leads to that link, and not to what the link leads to. */
static int on_link(const char *what, const char *link) {
  int fd = need(open(link, O_PATH | O_NOFOLLOW), link);
  printf("%s:", what);
  return fd;
}
static void show_link(const char *what, const char *link) {
  struct stat about;
  int fd = on_link(what, link), result = stat(name_of(fd), &about);
  printf(" %s", result < 0 ? error_name(errno) : type_of(&about));
  printf(", the same %d", leads_to(name_of(fd), fd));
  printf(", read %s", said(open(name_of(fd), O_RDONLY)));
  printf(", as a folder %s", said(open(name_of(fd), O_PATH | O_DIRECTORY)));
  int again = open(name_of(fd), O_PATH);
  printf(", only the name %s, which has it too %d", said(again), leads_to(name_of(again), fd));
  printf(", access %s\n", said(access(name_of(fd), X_OK)));
}
static void change_link(const char *what, const char *link) {
  static const struct timespec TIMES[2] = {{1, 0}, {2, 0}};
  int fd = on_link(what, link);
  printf(" chmod %s", said(chmod(name_of(fd), 0600)));
  printf(", times %s", said(utimensat(AT_FDCWD, name_of(fd), TIMES, 0)));
  printf(", now %s", said(utimensat(AT_FDCWD, name_of(fd), NULL, 0)));
  printf(", truncate %s\n", said(truncate(name_of(fd), 0)));
}
static void each_link(void (*look_at)(const char *what, const char *link)) {
  int ends[2];
  char pipe_name[40];
  need(symlink("nowhere", "link"), "symlink");
  need(pipe(ends), "pipe");
  snprintf(pipe_name, sizeof pipe_name, "/proc/self/fd/%d", ends[0]);
  look_at("a link in a folder", "link");
  look_at("the current folder", "/proc/self/cwd");
  look_at("a pipe", pipe_name);
}
static void links(void) { each_link(show_link); }
static void link_changes(void) { each_link(change_link); }

static const struct scene SCENES[] = {
    {"kinds", kinds},         {"files", files},     {"in-memory", in_memory}, {"terminals", terminals},
    {"own-terminal", own_terminal}, {"process", process}, {"names", names}, {"links", links},
    {"link-changes", link_changes},
};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }

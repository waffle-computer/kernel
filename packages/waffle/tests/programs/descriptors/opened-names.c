/* Which name the link of a descriptor says when its file has several: the one that it was opened by, as it is called now. */
#include "common.h"
#include <sys/socket.h>

/* `TURNS` times `PART` bytes are more than the kernel frees in one step. */
enum { TEXT = 256, PART = 1 << 16, TURNS = 40 };

static const char *link_of(int dir, const char *name) {
  static char text[TEXT];
  ssize_t count = readlinkat(dir, name, text, sizeof text - 1);
  if (count < 0) return error_name(errno);
  text[count] = 0;
  return text;
}
static const char *descriptor(int fd) {
  static char name[40];
  snprintf(name, sizeof name, "/proc/self/fd/%d", fd);
  return name;
}
/* Linux still has the name that is gone before this. */
static int is_deleted(const char *text) {
  static const char END[] = " (deleted)";
  size_t length = strlen(text), end = sizeof END - 1;
  return length > end && strcmp(text + length - end, END) == 0;
}
static void show(const char *what, int fd) {
  need(fd, what);
  const char *text = link_of(AT_FDCWD, descriptor(fd));
  printf("%s: %s\n", what, is_deleted(text) ? "deleted" : text);
}
static int by(const char *name) { return need(open(name, O_RDWR), name); }
static void must(int result, const char *what) { need(result, what); }

static void make_long(const char *name) {
  static char bytes[PART];
  int fd = by(name);
  memset(bytes, 'x', sizeof bytes);
  for (int turn = 0; turn < TURNS; turn++) need(write(fd, bytes, sizeof bytes), "write");
  close(fd);
}

/* One file in two folders. The first name is the older one. A scene shows both, so that a kernel which always says the same one is wrong. */
static void two_names(void) {
  must(mkdir("a", 0755), "a");
  must(mkdir("b", 0755), "b");
  make("a/one", "text");
  must(link("a/one", "b/two"), "b/two");
}

static void each(void) {
  char name[40];
  two_names();
  int one = by("a/one"), two = by("b/two"), again = by("b/two");
  show("the first name", one);
  show("the second name", two);
  show("the second name once more", again);
  snprintf(name, sizeof name, "/proc/%d/fd/%d", (int)getpid(), two);
  printf("by the number of the process: %s\n", link_of(AT_FDCWD, name));
  int held = need(open(descriptor(two), O_PATH | O_NOFOLLOW), "the link itself");
  printf("by the link itself: %s\n", link_of(held, ""));
  must(link("a/one", "a/three"), "a/three");
  show("after a third name", two);
}
static void ways(void) {
  struct stat found;
  two_names();
  must(symlink("../b/two", "a/link"), "a/link");
  must(symlink("b", "folder"), "folder");
  int folder = need(open("b", O_RDONLY | O_DIRECTORY), "b");
  must(stat("folder/../folder/two", &found), "stat");
  show("the first name", by("a/one"));
  show("through a link", by("a/link"));
  show("through the link of a folder", by("folder/two"));
  show("after stat", by("folder/../folder/two"));
  show("from a folder", openat(folder, "two", O_RDONLY));
  show("only the name", open("b/two", O_PATH));
  show("the link itself", open("a/link", O_PATH | O_NOFOLLOW));
  show("O_CREAT", open("b/two", O_RDWR | O_CREAT, 0644));
  show("O_CREAT through a link", open("a/link", O_RDWR | O_CREAT, 0644));
  show("O_TRUNC", open("b/two", O_RDWR | O_TRUNC));
  int new = open("b/new", O_RDWR | O_CREAT | O_EXCL, 0644);
  must(link("b/new", "a/new"), "a/new");
  show("a new file", new);
  make_long("a/one");
  show("a long file with O_TRUNC", open("b/two", O_RDWR | O_TRUNC));
}
static void moved(void) {
  two_names();
  int one = by("a/one"), two = by("b/two");
  must(rename("b/two", "b/new"), "rename");
  show("another name in its folder", two);
  show("the other one stays", one);
  must(rename("b/new", "a/new"), "rename");
  show("another folder", two);
  must(rename("a", "c"), "rename");
  show("a folder with another name", two);
  must(rename("c/one", "c/new"), "rename");
  show("a move to another name of the same file", two);
  show("which moves nothing", one);
}
static void gone(void) {
  two_names();
  int one = by("a/one"), two = by("b/two");
  must(unlink("b/two"), "unlink");
  show("the name is gone", two);
  show("the other one stays", one);
  must(link("a/one", "b/two"), "link");
  show("the file has that name again", two);
  int new = by("b/two");
  show("for who opens it now", new);
  make("other", "other");
  must(rename("other", "b/two"), "rename");
  show("another file has its place", new);
  show("and says so", by("b/two"));
  must(unlink("a/one"), "unlink");
  show("no name is left", one);
}
static void again(void) {
  two_names();
  int two = by("b/two");
  show("through a descriptor", open(descriptor(two), O_RDONLY));
  show("with O_CREAT", open(descriptor(two), O_RDWR | O_CREAT, 0644));
  must(unlink("b/two"), "unlink");
  show("when the name is gone", open(descriptor(two), O_RDONLY));
}
static void one_name(void) {
  make("file", "text");
  int fd = by("file");
  must(link("file", "second"), "link");
  must(unlink("file"), "unlink");
  show("only a later name is left", fd);
  must(unlink("second"), "unlink");
  show("none is left", fd);
}
static void link_descriptor(void) {
  int ends[2];
  two_names();
  must(pipe(ends), "pipe");
  int two = by("b/two");
  say("a name for a descriptor", linkat(AT_FDCWD, descriptor(two), AT_FDCWD, "a/new", AT_SYMLINK_FOLLOW));
  show("it", two);
  show("the new name", by("a/new"));
  say("without following", linkat(AT_FDCWD, descriptor(two), AT_FDCWD, "a/newer", 0));
  say("a name for a pipe", linkat(AT_FDCWD, descriptor(ends[0]), AT_FDCWD, "a/pipe", AT_SYMLINK_FOLLOW));
  must(unlink("b/two"), "unlink");
  say("after its own name is gone", linkat(AT_FDCWD, descriptor(two), AT_FDCWD, "b/new", AT_SYMLINK_FOLLOW));
  show("it", two);
  must(unlink("b/new") | unlink("a/new") | unlink("a/one"), "unlink");
  say("after all are gone", linkat(AT_FDCWD, descriptor(two), AT_FDCWD, "b/last", AT_SYMLINK_FOLLOW));
}

static void send_one(int to, int fd) {
  char room[CMSG_SPACE(sizeof(int))] = {0}, byte = 'x';
  struct iovec part = {&byte, 1};
  struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1, .msg_control = room, .msg_controllen = sizeof room};
  struct cmsghdr *head = CMSG_FIRSTHDR(&message);
  head->cmsg_level = SOL_SOCKET;
  head->cmsg_type = SCM_RIGHTS;
  head->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(head), &fd, sizeof fd);
  need(sendmsg(to, &message, MSG_DONTWAIT), "sendmsg");
}
static int receive_one(int from) {
  char room[CMSG_SPACE(sizeof(int))], byte;
  struct iovec part = {&byte, 1};
  struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1, .msg_control = room, .msg_controllen = sizeof room};
  need(recvmsg(from, &message, MSG_DONTWAIT), "recvmsg");
  struct cmsghdr *head = CMSG_FIRSTHDR(&message);
  int fd = -1;
  if (head) memcpy(&fd, CMSG_DATA(head), sizeof fd);
  return fd;
}
static void passed(void) {
  char number[16];
  two_names();
  int two = by("b/two");
  show("the first name", by("a/one"));
  show("dup", dup(two));
  pid_t child = checked(fork());
  if (child == 0) {
    show("fork", two);
    must(rename("b/two", "b/new"), "rename");
    _exit(0);
  }
  news_of(child, 0);
  show("a move by the child", two);
  snprintf(number, sizeof number, "%d", two);
  child = checked(fork());
  if (child == 0) {
    execlp("opened-names", "opened-names", "told", number, (char *)NULL);
    _exit(97);
  }
  printf("%s\n", news_of(child, 0));
}
static void sent(void) {
  int sockets[2];
  two_names();
  need(socketpair(AF_UNIX, SOCK_STREAM, 0, sockets), "socketpair");
  int one = by("a/one"), two = by("b/two");
  send_one(sockets[1], two);
  must(rename("b/two", "b/new"), "rename");
  int copy = receive_one(sockets[0]);
  close(two);
  show("moved on its way", copy);
  send_one(sockets[1], one);
  must(unlink("a/one"), "unlink");
  close(one);
  show("removed on its way", receive_one(sockets[0]));
}
static int told(const char *number) {
  begin();
  show("exec", atoi(number));
  return 0;
}
/* For who has no `ln`. */
static void names(void) {
  must(link("one", "two"), "link");
  must(symlink("two", "link"), "symlink");
}
static void program(void) { printf("the program: %s\n", link_of(AT_FDCWD, "/proc/self/exe")); }

static const struct scene SCENES[] = {
    {"each", each},   {"ways", ways},     {"moved", moved},
    {"gone", gone},   {"again", again},   {"one-name", one_name},
    {"link", link_descriptor},
    {"passed", passed}, {"sent", sent},   {"names", names},
    {"program", program},
};
int main(int argc, char **argv) {
  if (argc == 3) return told(argv[2]);
  return PLAY(SCENES, argv[1]);
}

/* What two descriptors share when one is a copy of the other: where they are, their flags, and their end. */
#include "common.h"
#include <signal.h>
#include <sys/ioctl.h>

static const char *flags_of(int fd) {
  static char text[40];
  int flags = fcntl(fd, F_GETFL);
  if (flags < 0) return error_name(errno);
  static const char *const WAYS[] = {"reads", "writes", "both"};
  int way = (flags & O_ACCMODE) == O_RDONLY ? 0 : 2;
  if ((flags & O_ACCMODE) == O_WRONLY) way = 1;
  snprintf(text, sizeof text, "%s%s%s", WAYS[way], flags & O_APPEND ? " append" : "", flags & O_NONBLOCK ? " nonblock" : "");
  return text;
}
/* The child writes when it is told to, and changes the flags. */
static void processes(void) {
  int to[2], from[2], fd = need(open("f", O_RDWR | O_CREAT, 0644), "f");
  need(pipe(to), "pipe");
  need(pipe(from), "pipe");
  need(write(fd, "abcd", 4), "write");
  pid_t child = checked(fork());
  if (child == 0) {
    hear(to[0]);
    printf("the child sees: %s\n", flags_of(fd));
    lseek(fd, 0, SEEK_SET);
    write(fd, "EF", 2);
    fcntl(fd, F_SETFL, 0);
    tell(from[1], 'w');
    hear(to[0]);
    fcntl(fd, F_SETFL, O_APPEND);
    _exit(0);
  }
  fcntl(fd, F_SETFL, O_APPEND | O_NONBLOCK);
  tell(to[1], 'g');
  hear(from[0]);
  printf("the file: %s\n", text_of("f"));
  printf("the parent sees: %s\n", flags_of(fd));
  lseek(fd, 0, SEEK_SET);
  write(fd, "XY", 2);
  printf("the file: %s\n", text_of("f"));
  tell(to[1], 'g');
  printf("%s\n", news_of(child, 0));
  printf("the parent sees: %s\n", flags_of(fd));
}
static void copies(void) {
  int fd = need(open("f", O_RDWR | O_CREAT, 0644), "f"), copy = dup(fd);
  write(fd, "one ", 4);
  write(copy, "two ", 4);
  printf("the file: %s, both at %lld and %lld\n", text_of("f"), at(fd), at(copy));
  lseek(copy, 4, SEEK_SET);
  printf("after lseek of the copy the first gives: %s\n", rest_of(fd));
  char part[4] = {0};
  pread(fd, part, 3, 0);
  pwrite(copy, "ONE", 3, 0);
  printf("pread gives %s, pwrite makes: %s\n", part, text_of("f"));
  printf("both are still at %lld and %lld\n", at(fd), at(copy));
  fcntl(copy, F_SETFL, O_APPEND);
  lseek(fd, 0, SEEK_SET);
  write(fd, "end", 3);
  printf("the first appends too: %s, %s\n", text_of("f"), flags_of(fd));
  close(fd);
  say("the copy after the close of the first", write(copy, "!", 1));
  say("the first", write(fd, "!", 1));
  printf("the file: %s\n", text_of("f"));
}
static void show_unread(const char *when, int fd) {
  int count = -1;
  int result = ioctl(fd, FIONREAD, &count);
  printf("%s: %s, %d\n", when, said(result), count);
}
static void unread(void) {
  make("f", "abcdef");
  int fd = need(open("f", O_RDONLY), "f"), copy = dup(fd);
  show_unread("at the start", fd);
  lseek(copy, 2, SEEK_SET);
  show_unread("after a seek of the copy", fd);
  lseek(copy, 0, SEEK_END);
  show_unread("at the end", fd);
  int grown = need(open("g", O_RDWR | O_CREAT | O_CLOEXEC, 0600), "g");
  need(ftruncate(grown, 10), "ftruncate");
  lseek(grown, -4, SEEK_END);
  show_unread("in a file that was made longer", grown);
}
/* Many small writes of two processes through one description, which begin together. None may be lost or lie over another. */
static void together(void) {
  enum { ROUNDS = 20000 };
  static char text[ROUNDS * 4 + 1];
  int to[2], from[2], fd = need(open("f", O_RDWR | O_CREAT, 0644), "f");
  need(pipe(to), "pipe");
  need(pipe(from), "pipe");
  pid_t child = checked(fork());
  if (child == 0) {
    tell(from[1], 'r');
    hear(to[0]);
  } else {
    hear(from[0]);
    tell(to[1], 'g');
  }
  for (int round = 0; round < ROUNDS; round++) write(fd, child == 0 ? "bb" : "aa", 2);
  if (child == 0) _exit(0);
  news_of(child, 0);
  int count = pread(fd, text, sizeof text, 0), torn = 0, a = 0;
  for (int each = 0; each + 1 < count; each += 2) {
    torn += text[each] != text[each + 1];
    a += text[each] == 'a';
  }
  printf("bytes %d, torn %d, from the parent %d\n", count, torn, a * 2);
}
/* Close-on-exec belongs to the number. A copy begins without it. */
static void close_on_exec(void) {
  int fd = need(open("/dev/null", O_RDONLY | O_CLOEXEC), "/dev/null");
  printf("the first %d, ", fcntl(fd, F_GETFD));
  printf("dup %d, ", fcntl(dup(fd), F_GETFD));
  printf("F_DUPFD %d, ", fcntl(fcntl(fd, F_DUPFD, 20), F_GETFD));
  printf("dup2 %d\n", fcntl(dup2(fd, 30), F_GETFD));
}
static void created(void) {
  printf("new, for writing and nonblock: %s\n", flags_of(open("a", O_WRONLY | O_CREAT | O_NONBLOCK, 0600)));
  printf("new, for both and append: %s\n", flags_of(open("b", O_RDWR | O_CREAT | O_EXCL | O_APPEND, 0600)));
  int reader = open("c", O_RDONLY | O_CREAT, 0600);
  printf("new, for reading: %s\n", flags_of(reader));
  say("a write there", write(reader, "x", 1));
  int none = open("d", O_RDWR | O_CREAT, 0000);
  say("new, with no permission for anybody: a write", write(none, "x", 1));
  say("another open of it", open("d", O_RDONLY));
}
static void synced(void) {
  int fd = open("f", O_WRONLY | O_CREAT | O_SYNC, 0644);
  printf("O_SYNC: %s, kept %d\n", said(fd), fd >= 0 && (fcntl(fd, F_GETFL) & O_SYNC) == O_SYNC);
}

static const struct scene SCENES[] = {
    {"processes", processes}, {"copies", copies}, {"together", together}, {"close-on-exec", close_on_exec}, {"created", created}, {"synced", synced}, {"unread", unread},
};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }

/* Which file `/proc/PID/exe` says that a program is, for others and for itself, however the program was started. */
#include "common.h"

enum { COPY = 1 << 16 };
static const char SELF[] = "/proc/self/exe";

static const char *link_of(const char *path) {
  static char texts[2][TEXT];
  static int next;
  char *text = texts[next++ % 2];
  ssize_t length = readlink(path, text, TEXT - 1);
  if (length < 0) return error_name(errno);
  text[length] = 0;
  return text;
}
/* Linux still has the name that is gone before this. */
static const char *shown(const char *text) {
  static const char END[] = " (deleted)";
  size_t length = strlen(text), end = sizeof END - 1;
  return length > end && strcmp(text + length - end, END) == 0 ? "deleted" : text;
}
static void copy(const char *from, const char *to) {
  static char bytes[COPY];
  int in = (int)must(open(from, O_RDONLY), from), out = (int)must(open(to, O_WRONLY | O_CREAT | O_EXCL, 0755), to);
  ssize_t count;
  while ((count = must(read(in, bytes, sizeof bytes), "read")) > 0)
    if (write(out, bytes, (size_t)count) != count) give_up("write");
  close(in);
  close(out);
}

static void start(const char *path, char *how) {
  char *args[] = {"program-path", how, NULL};
  execv(path, args);
  give_up(path);
}
/* It says what it finds itself, and stops so that its parent can look. */
static void stay(void) {
  printf("  itself: %s\n", shown(link_of(SELF)));
  raise(SIGSTOP);
}
static void look(const char *what, const char *path, char *how) {
  printf("%s\n", what);
  pid_t child = checked(fork());
  if (child == 0) start(path, how);
  const char *said = news(child, WUNTRACED);
  if (strncmp(said, "stopped", 7) != 0) printf("  %s\n", said);
  printf("  others: %s\n", shown(link_of(proc_path(child, "exe"))));
  send_to(child, SIGKILL);
  send_to(child, SIGCONT);
  end_of(child);
}
static const char *descriptor(int fd) {
  static char name[40];
  snprintf(name, sizeof name, "/proc/self/fd/%d", fd);
  return name;
}

int main(int count, char **args) {
  begin();
  if (count > 1 && strcmp(args[1], "stay") == 0) return stay(), 0;
  if (count > 1 && strcmp(args[1], "again") == 0) start(SELF, "stay");
  copy(SELF, "program");
  must(symlink("program", "link"), "symlink");
  look("by its name", "./program", "stay");
  look("by a link", "./link", "stay");
  look("by /proc/self/exe", "./link", "again");
  int fd = (int)must(open("link", O_RDONLY | O_CLOEXEC), "open");
  look("by a descriptor that closes with exec", descriptor(fd), "stay");
  must(unlink("program"), "unlink");
  look("by the descriptor of a file without a name", descriptor(fd), "stay");
  return 0;
}

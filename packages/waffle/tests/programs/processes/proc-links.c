/* Links of `/proc` that somebody holds while their process ends and is collected: its program and three of its files. */
#include "common.h"
#include <signal.h>

static const char *text_of(int link) {
  static char text[TEXT];
  ssize_t length = readlinkat(link, "", text, sizeof text);
  return length < 0 ? error_name(errno) : "a path";
}
static int hold(const char *path, const char *name) {
  struct stat about;
  int link = (int)must(open(path, O_PATH | O_NOFOLLOW), name);
  must(fstat(link, &about), name);
  printf("%s: link %d, mode %o, size %d, %s\n", name, S_ISLNK(about.st_mode), (unsigned)(about.st_mode & 0777),
         (int)about.st_size, text_of(link));
  return link;
}
static void held(char **args) {
  (void)args;
  static const struct { int flags; const char *name; } ways[] = {{O_RDONLY, "read"}, {O_WRONLY, "write"}, {O_RDWR, "both"}};
  enum { WAYS = 3 };
  int line[2], files[WAYS], links[WAYS];
  char path[64];
  close_others();
  two_ends(line);
  for (int way = 0; way < WAYS; way++) files[way] = (int)must(open("/dev/null", ways[way].flags), "open");
  pid_t child = checked(fork());
  if (child == 0) {
    not_forever();
    close(line[1]);
    hear(line[0]);
    _exit(0);
  }
  close(line[0]);
  int program = hold(proc_path(child, "exe"), "its program");
  for (int way = 0; way < WAYS; way++) {
    snprintf(path, sizeof path, "fd/%d", files[way]);
    links[way] = hold(proc_path(child, path), ways[way].name);
    close(files[way]);
  }
  close(line[1]);
  until_zombie(child);
  printf("ended: %s, %s\n", text_of(program), text_of(links[0]));
  puts(end_of(child));
  /* Older kernels say EACCES here, and newer ones ENOENT. */
  char name;
  printf("collected: they lead nowhere: %d\n", readlinkat(program, "", &name, 1) < 0 && readlinkat(links[0], "", &name, 1) < 0);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"held", held}, {0}}, args);
}

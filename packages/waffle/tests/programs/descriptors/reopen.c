/*
 * `/dev/fd/N` and `/proc/self/fd/N`: opening one opens the same file anew. The argument says which of both spellings,
 * with `N` for the number.
 */
#include "common.h"

static const char *spelling = "/dev/fd/N";
static const char *spelled(const char *how, int fd) {
  static char name[128];
  const char *at_number = strchr(how, 'N');
  snprintf(name, sizeof name, "%.*s%d%s", (int)(at_number - how), how, fd, at_number + 1);
  return name;
}
static const char *name_of(int fd) { return spelled(spelling, fd); }
static int again(int fd, int flags) { return open(name_of(fd), flags); }
static int source_of(const char *text, int flags) {
  make("f", text);
  return need(open("f", flags), "f");
}
static int count_before;
static void none_left(void) { printf("no descriptor is left over: %d\n", count_open() == count_before); }

static void offsets(void) {
  int source = source_of("abcdef", O_RDWR);
  lseek(source, 2, SEEK_SET);
  int other = again(source, O_RDONLY);
  printf("the new one: %s\n", rest_of(other));
  printf("the old one is at %lld, the new one at %lld\n", at(source), at(other));
  lseek(other, 1, SEEK_SET);
  close(source);
  printf("without the old one: %s\n", rest_of(other));
  int writer = open("f", O_WRONLY);
  lseek(writer, 6, SEEK_SET);
  write(writer, "!", 1);
  printf("from one for writing: %s, which is at %lld\n", rest_of(again(writer, O_RDONLY)), at(writer));
}
static void truncates(void) {
  int source = source_of("abcdef", O_RDONLY);
  lseek(source, 3, SEEK_SET);
  int other = again(source, O_WRONLY | O_TRUNC);
  say("from one for reading, with O_TRUNC", other);
  write(other, "x", 1);
  printf("the file: %s, the old one is at %lld\n", text_of("f"), at(source));
}
static int has(int fd, int flag) { return (fcntl(fd, F_GETFL) & flag) != 0; }
static void flags(void) {
  int source = source_of("abc", O_RDWR), other = again(source, O_WRONLY | O_APPEND | O_NONBLOCK);
  write(other, "d", 1);
  write(source, "X", 1);
  printf("the file: %s\n", text_of("f"));
  printf("the new one: append %d, nonblock %d\n", has(other, O_APPEND), has(other, O_NONBLOCK));
  printf("the old one: append %d, nonblock %d\n", has(source, O_APPEND), has(source, O_NONBLOCK));
}
static void unlinked(void) {
  int source = source_of("abcdef", O_RDONLY);
  need(unlink("f"), "unlink");
  make("f", "another");
  int other = again(source, O_RDONLY);
  close(source);
  printf("the unlinked one: %s\n", rest_of(other));
}
/* The file's mode decides, not how the old one was opened. */
static void modes(void) {
  int source = source_of("abcdef", O_RDWR);
  count_before = count_open();
  fchmod(source, 0200);
  say("a file only for writing, for reading", again(source, O_RDONLY));
  fchmod(source, 0400);
  say("a file only for reading, with O_TRUNC", again(source, O_WRONLY | O_TRUNC));
  say("for both", again(source, O_RDWR));
  none_left();
  printf("it still has: %s\n", rest_of(again(source, O_RDONLY)));
}
static void other_way(void) {
  int ends[2];
  need(pipe(ends), "pipe");
  say("the end for writing, opened for reading", again(ends[1], O_RDONLY));
  say("the end for reading, opened for writing", again(ends[0], O_WRONLY));
}
static void pipes(void) {
  int ends[2];
  need(pipe(ends), "pipe");
  int reader = need(again(ends[0], O_RDONLY), "the end for reading");
  int writer = need(again(ends[1], O_WRONLY), "the end for writing");
  write(writer, "pipe", 4);
  char two[3] = {0};
  read(reader, two, 2);
  printf("the new end: %s\n", two);
  read(ends[0], two, 2);
  printf("the old end: %s\n", two);
  close(ends[1]);
  tell(writer, 'x');
  close(writer);
  printf("then: %c, ", hear(ends[0]));
  printf("and the end: %d\n", hear(ends[0]) == 0);
}
static void errors(void) {
  int source = source_of("abcdef", O_RDWR), closed = dup(source);
  close(closed);
  count_before = count_open();
  say("a closed number", again(closed, O_RDONLY));
  say("O_DIRECTORY for a file", again(source, O_RDONLY | O_DIRECTORY));
  say("O_CREAT and O_EXCL", open(name_of(source), O_RDWR | O_CREAT | O_EXCL, 0644));
  say("O_NOFOLLOW", again(source, O_RDONLY | O_NOFOLLOW));
  char name[160];
  snprintf(name, sizeof name, "%s/", name_of(source));
  say("a slash behind it", open(name, O_WRONLY | O_TRUNC));
  snprintf(name, sizeof name, "%s/.", name_of(source));
  say("a slash and a dot", open(name, O_WRONLY | O_TRUNC));
  char with_zero[] = "0N";
  snprintf(name, sizeof name, "%s", spelling);
  *strchr(name, 'N') = 0;
  strcat(name, with_zero);
  say("a zero before the number", open(spelled(name, source), O_RDONLY));
  int folder = open(".", O_RDONLY | O_DIRECTORY);
  say("a folder for writing", again(folder, O_WRONLY));
  say("a folder with O_TRUNC", again(folder, O_RDONLY | O_TRUNC));
  int other = again(folder, O_RDONLY | O_DIRECTORY);
  say("a folder", other);
  say("a file in it", faccessat(other, "f", F_OK, 0));
  close(folder);
  close(other);
  none_left();
  printf("the file: %s\n", text_of("f"));
}
static void lowest(void) {
  int source = source_of("abcdef", O_RDWR);
  int hole = again(source, O_RDONLY), last = again(source, O_RDONLY);
  close(hole);
  printf("the lowest free number: %d\n", again(source, O_RDONLY) == hole && last > hole);
}
/* Other names for the same thing, from the folder `/` and with a detour. */
static void spellings(void) {
  static const char *const ALL[] = {
      "dev/fd/N", "proc/self/fd/N", "./dev//fd/./N", "../dev/fd/N", "work/../dev/fd/N", "/proc/self/../self/fd/N",
  };
  int source = source_of("abcdef", O_RDWR);
  lseek(source, 3, SEEK_SET);
  need(chdir("/"), "chdir");
  for (size_t each = 0; each < sizeof ALL / sizeof *ALL; each++) {
    int fd = open(spelled(ALL[each], source), O_RDONLY);
    printf("%s: %s\n", ALL[each], fd < 0 ? error_name(errno) : rest_of(fd));
    close(fd);
  }
  /* The same names below another folder are files like any others. */
  char name[64];
  need(chdir("/work"), "chdir");
  need(mkdir("dev", 0755), "dev");
  need(mkdir("dev/fd", 0755), "dev/fd");
  snprintf(name, sizeof name, "%s", spelled("dev/fd/N", source));
  say("the same below /work", open(name, O_RDONLY));
  make(name, "ordinary");
  printf("and when it is there: %s\n", text_of(name));
}
static void standard(void) {
  int source = source_of("abcdef", O_RDWR), out = dup(1);
  FILE *say_to = fdopen(out, "w");
  static const char *const NAMES[] = {"/dev/stdin", "/dev/stdout", "/dev/stderr"};
  lseek(source, 2, SEEK_SET);
  for (int fd = 0; fd < 3; fd++) {
    need(dup2(source, fd), "dup2");
    int other = open(NAMES[fd], O_RDONLY);
    fprintf(say_to, "%s: %s, ", NAMES[fd], other < 0 ? error_name(errno) : rest_of(other));
    fprintf(say_to, "the old one is at %lld, ", at(source));
    close(other);
    close(fd);
    other = open(NAMES[fd], O_RDONLY);
    fprintf(say_to, "closed: %s\n", said(other));
    need(dup2(source, fd), "dup2");
  }
  fflush(say_to);
}

static const struct scene SCENES[] = {
    {"offsets", offsets}, {"truncates", truncates}, {"flags", flags},   {"unlinked", unlinked},   {"modes", modes},
    {"pipes", pipes}, {"other-way", other_way},     {"errors", errors},       {"lowest", lowest}, {"spellings", spellings}, {"standard", standard},
};
int main(int argc, char **argv) {
  if (argc > 2) spelling = argv[2];
  return PLAY(SCENES, argv[1]);
}

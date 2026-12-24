/* The current folder and an open one are the folder itself, whatever its name is now. */
#include "common.h"
#include <signal.h>

static const char *here(void) {
  static char path[256];
  return getcwd(path, sizeof path) ? path : error_name(errno);
}
static void make_two(void) {
  need(mkdir("a", 0755), "a");
  need(mkdir("b", 0755), "b");
  make("a/note", "the first");
  make("b/note", "the second");
  make("beside", "beside");
}
static void renamed(void) {
  make_two();
  need(chdir("a"), "chdir");
  need(rename("../a", "../moved"), "rename");
  printf("%s: %s\n", here(), text_of("note"));
  need(mkdir("../a", 0755), "a again");
  make("../a/note", "a new one");
  printf("with a new folder of that name: %s, %s\n", here(), text_of("note"));
  int other = need(open("../b", O_RDONLY | O_DIRECTORY), "b");
  need(rename("../b", "../b2"), "rename");
  say("fchdir", fchdir(other));
  close(other);
  printf("%s: %s\n", here(), text_of("note"));
}
static void errors(void) {
  make_two();
  char small[8];
  memset(small, '#', sizeof small);
  need(chdir("a"), "chdir");
  char *answer = getcwd(small, 6);
  int error = errno;
  int is_same = 1;
  for (size_t each = 6; each < sizeof small; each++) is_same &= small[each] == '#';
  printf("getcwd with too little room: %s, nothing behind it: %d\n", answer ? "ok" : error_name(error), is_same);
  say("chdir to a file", chdir("note"));
  say("chdir to nothing", chdir("nothing"));
  int file = open("note", O_RDONLY), closed = dup(file);
  close(closed);
  say("fchdir to a file", fchdir(file));
  say("fchdir to a closed one", fchdir(closed));
  printf("still %s\n", here());
}
static void removed(void) {
  make_two();
  unlink("a/note");
  need(chdir("a"), "chdir");
  int folder = open(".", O_RDONLY | O_DIRECTORY);
  need(rmdir("../a"), "rmdir");
  printf("getcwd: %s\n", here());
  say("a new file", open("new", O_WRONLY | O_CREAT, 0644));
  say("another name", access("anything", F_OK));
  struct stat about, parent;
  printf("the folder above: %s, ", said(stat("..", &about)));
  printf("%s, ", said(stat("/work", &parent)));
  printf("the same %d\n", about.st_ino == parent.st_ino);
  printf("beside it: %s\n", text_of("../beside"));
  need(chdir("/tmp"), "chdir");
  int beside = openat(folder, "../beside", O_RDONLY);
  printf("through the open folder: %s\n", beside < 0 ? error_name(errno) : rest_of(beside));
  say("another name there", openat(folder, "anything", O_RDONLY));
}
/* The child moves, and the parent stays. Then the child's folder gets another name, and it starts another program. */
static void child_moves(void) {
  int to[2], from[2];
  make_two();
  need(pipe(to), "pipe");
  need(pipe(from), "pipe");
  pid_t child = checked(fork());
  if (child == 0) {
    int folder = open("b", O_RDONLY | O_DIRECTORY);
    printf("the child begins in %s\n", here());
    chdir("a");
    fchdir(folder);
    printf("and goes to %s\n", here());
    tell(from[1], 'm');
    hear(to[0]);
    execl("/tests/descriptors/folders", "folders", "look", NULL);
    give_up("exec");
  }
  hear(from[0]);
  printf("the parent is in %s\n", here());
  need(rename("b", "b2"), "rename");
  need(mkdir("b", 0755), "b again");
  make("b/note", "a new one");
  tell(to[1], 'g');
  printf("%s\n", news_of(child, 0));
}
static void look(void) { printf("the new program is in %s: %s\n", here(), text_of("note")); }
static void links(void) {
  make_two();
  need(mkdir("a/deep", 0755), "deep");
  need(symlink("a/deep", "short"), "symlink");
  need(chdir("short"), "chdir");
  printf("through a link: %s\n", here());
  need(chdir(".."), "chdir");
  printf("and up: %s\n", here());
  need(chdir("../short/../../b/./"), "chdir");
  printf("over a link and back: %s\n", here());
}
/* A name that ends with a dot or a slash is the folder itself. */
static void dots(void) {
  need(mkdir("a", 0755), "a");
  need(mkdir("a/sub", 0755), "sub");
  need(chdir("a"), "chdir");
  const char *names[] = {".", "./", "sub/."};
  for (int each = 0; each < 3; each++) {
    struct stat about;
    struct timespec times[2] = {{1000 + each, 0}, {2000 + each, 500}};
    int mode = chmod(names[each], 0750 - each * 010);
    printf("%s: chmod %s, ", names[each], said(mode));
    printf("utimensat %s, ", said(utimensat(AT_FDCWD, names[each], times, 0)));
    need(stat(each == 2 ? "/work/a/sub" : "/work/a", &about), "stat");
    printf("%o, %lld and %lld.%ld\n", about.st_mode & 0777, (long long)about.st_atim.tv_sec,
           (long long)about.st_mtim.tv_sec, about.st_mtim.tv_nsec);
  }
}

static const struct scene SCENES[] = {
    {"renamed", renamed}, {"errors", errors}, {"removed", removed}, {"child-moves", child_moves},
    {"look", look},       {"links", links},   {"dots", dots},
};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }

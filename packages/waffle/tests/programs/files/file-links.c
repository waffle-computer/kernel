/* Symbolic links: where they lead, what is said about them, and what `..` means behind one. */
#define _GNU_SOURCE 1
#include "files.h"
#include <sys/wait.h>

static void link_to(const char *target, const char *path) { must(symlink(target, path) == 0, path); }
static void folder(const char *path) { must(mkdir(path, 0755) == 0, path); }
static void points(const char *path) {
  char target[64];
  ssize_t count = readlink(path, target, sizeof target);
  printf("%s -> ", path);
  if (count < 0) puts(error_name(errno));
  else printf("%.*s\n", (int)count, target);
}

/* `..` is the parent of where the link leads, and not of the link. */
static void parents(void) {
  folder("a");
  folder("a/b");
  folder("a/b/c");
  folder("d");
  put("file", "at the top");
  put("a/file", "in a");
  put("a/b/file", "in b");
  link_to("a/b", "deep");
  link_to("../a/b", "a/up");
  link_to("a//./b/../../d", "raw");
  link_to("/work/a/b", "whole");
  link_to("/work/../work/./a/b/", "round");
  link_to("../../../../../../work/a/b", "over");
  show("deep/file");
  show("deep/../file");
  show("deep/../../file");
  show("a/up/../file");
  show("raw/../file");
  show("whole/../file");
  show("round/../file");
  show("over/../file");
  show("d/../a/./b//c/../file");
  points("raw");
  printf("deep/.. is a: %d, deep/. is a/b: %d\n", is_same(link_of("deep/.."), stat_of("a")),
         is_same(link_of("deep/."), stat_of("a/b")));
  TRY(rename("a/b", "d/b"));
  printf("after a move d/b/.. is d: %d\n", is_same(stat_of("d/b/.."), stat_of("d")));
  show("d/b/../../file");
  show("d/b/c/../file");
  show("missing/../file");
  show("a/file/..");
  show("a/file/../file");
  printf("/.. is /: %d\n", is_same(stat_of("/.."), stat_of("/")));
  int fd = open("d", O_RDONLY | O_DIRECTORY);
  show_at(fd, "../a/file");
  show_at(fd, "../../../../work/a/file");
}
/* A write through a link lands where it leads. */
static void through(void) {
  folder("packages");
  folder("packages/member");
  folder("modules");
  put("packages/member/index", "before");
  link_to("../packages//member", "modules/member");
  show("modules/member/index");
  put("modules/member/index", "after");
  show("packages/member/index");
  points("modules/member");
  lstats("modules/member");
  stats("modules/member");
  printf("one file: %d\n", is_same(stat_of("modules/member/index"), stat_of("packages/member/index")));
  link_to("packages/member/index", "final");
  printf("a link is a file of its own: %d\n", !is_same(link_of("final"), stat_of("final")));
  OPEN("final", O_RDONLY | O_NOFOLLOW);
  OPEN("modules/member", O_RDONLY | O_NOFOLLOW);
  OPEN("modules/member/index", O_RDONLY | O_NOFOLLOW);
}
static void targets(void) {
  static const char *const all[] = {"../packages//m\xc3\xa9mber/./index", "a", "/", "..", "//x//", "a b\n\t",
                                    "\xef\xbb\xbfmark", "\xf0\x9f\x98\x80"};
  char target[64];
  int right = 0;
  for (int at = 0; at < 8; at++) {
    MUST(symlink(all[at], "link") == 0);
    ssize_t count = readlink("link", target, sizeof target);
    right += count == (ssize_t)strlen(all[at]) && memcmp(target, all[at], count) == 0 &&
             link_of("link").st_size == count;
    MUST(unlink("link") == 0);
  }
  printf("%d of 8 come back as they were, with their length as the size\n", right);
  link_to("../packages/member", "cut");
  memset(target, '#', sizeof target);
  COUNT(readlink("cut", target, 5));
  printf("\"%.8s\"\n", target);
  TRY(symlink("", "empty"));
  lstats("empty");
  static char longest[4097];
  memset(longest, 'a', 4096);
  TRY(symlink(longest, "too-long"));
  lstats("too-long");
  longest[4095] = 0;
  TRY(symlink(longest, "longest"));
  COUNT(link_of("longest").st_size);
  static char back[4096];
  printf("all of it back: %d\n", readlink("longest", back, sizeof back) == 4095 && memcmp(back, longest, 4095) == 0);
  TRY(symlink("x", "cut"));
  COUNT(readlink("missing", target, 5));
  put("file", "x");
  COUNT(readlink("file", target, 5));
  COUNT(readlink(".", target, 5));
}
static void dangling(void) {
  link_to("missing", "link");
  folder("dir");
  link_to("absent/new", "no-parent");
  lstats("link");
  stats("link");
  points("link");
  OPEN("link", O_RDONLY);
  OPEN("link", O_WRONLY | O_CREAT | O_EXCL);
  OPEN("link", O_WRONLY | O_CREAT | O_NOFOLLOW);
  stats("missing");
  OPEN("no-parent", O_WRONLY | O_CREAT);
  TRY(mkdir("link", 0755));
  TRY(mkfifo("link", 0644));
  TRY(link("link", "link"));
  umask(027);
  int fd = open("link", O_WRONLY | O_CREAT, 0666);
  COUNT(write(fd, "made", 4));
  show("missing");
  printf("missing is %04o\n", mode_of("missing"));
  lstats("link");
  points("link");
  TRY(unlink("link"));
  show("missing");
}
/* One file with several names. */
static void hard(void) {
  struct stat found;
  char text[8] = "";
  put("one", "before");
  folder("dir");
  int fd = open("one", O_RDONLY);
  TRY(link("one", "dir/two"));
  printf("one file: %d, %d links\n", is_same(stat_of("one"), stat_of("dir/two")), (int)stat_of("one").st_nlink);
  TRY(link("one", "dir/two"));
  TRY(rename("dir/two", "three"));
  TRY(rename("one", "three"));
  printf("renaming one of its names to the other keeps both: %d links\n", (int)stat_of("one").st_nlink);
  TRY(unlink("one"));
  printf("%d link\n", (int)stat_of("three").st_nlink);
  TRY(unlink("three"));
  COUNT(read(fd, text, 6));
  MUST(fstat(fd, &found) == 0);
  printf("\"%s\", %d links\n", text, (int)found.st_nlink);
  TRY(link("dir", "folder"));
  put("target", "x");
  link_to("target", "link");
  TRY(linkat(AT_FDCWD, "link", AT_FDCWD, "of-link", 0));
  printf("a second name of the link: %d\n", is_same(link_of("of-link"), link_of("link")));
  TRY(link("target", "/dev/target"));
  TRY(rename("target", "/dev/target"));
}
static void hard_through(void) {
  put("target", "x");
  link_to("target", "link");
  TRY(linkat(AT_FDCWD, "link", AT_FDCWD, "of-target", AT_SYMLINK_FOLLOW));
  lstats("of-target");
  printf("a second name of the file: %d\n", is_same(link_of("of-target"), link_of("target")));
}
/* Names of our own that look like the system's. */
static void look_alikes(void) {
  folder("dev");
  folder("proc");
  folder("proc/1");
  put("proc/1/comm", "mine");
  put("dev/null", "not empty");
  put("dev/fd", "not a folder");
  link_to("1", "proc/self");
  link_to("/dev/null", "nul");
  link_to("/dev/null/", "nul-slash");
  link_to("/dev/fd", "fds");
  show("proc/self/comm");
  show("dev/null");
  show("dev/fd");
  show("nul");
  OPEN("nul-slash", O_RDONLY);
  int fd = open("dev/null", O_RDONLY);
  char path[32];
  snprintf(path, sizeof path, "fds/%d", fd);
  printf("by way of a link to /dev/fd: %d\n", is_same(stat_of(path), stat_of("dev/null")));
  MUST(chdir("dev") == 0);
  show("null");
  printf("a deep path back to /dev/null: ");
  static char deep[4096];
  for (int at = 0; at < 96; at++) strcat(deep, "d/");
  for (int at = 0; at < 96; at++) {
    must(mkdir("d", 0755) == 0 && chdir("d") == 0, "d");
    strcat(deep, "../");
  }
  MUST(chdir("/work/dev") == 0);
  strcat(deep, "../../dev/null");
  printf("%d\n", is_same(stat_of(deep), stat_of("/dev/null")));
}
/* The output is a pipe or a file, and never a folder. */
static void below_output(void) {
  link_to("/dev/stdout", "out");
  OPEN("out/child", O_RDONLY);
  stats("out/child");
}

SCENES({"parents", parents}, {"through", through}, {"targets", targets}, {"dangling", dangling}, {"hard", hard},
       {"hard-through", hard_through}, {"below-output", below_output}, {"look-alikes", look_alikes})

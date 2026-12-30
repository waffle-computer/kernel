/* What paths with links in them lead to. It is given a folder with those links that Node lets no program make. Linux prints the same. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

enum { ROOM = 512 };
#define TRY(call) printf("%s: %s\n", #call, (call) == 0 ? "ok" : reason())

/* Each C library has its own words for them. */
static const char *reason(void) {
  static char number[16];
  switch (errno) {
    case EBUSY: return "EBUSY";
    case EEXIST: return "EEXIST";
    case EINVAL: return "EINVAL";
    case EISDIR: return "EISDIR";
    case ELOOP: return "ELOOP";
    case ENOENT: return "ENOENT";
    case ENOTDIR: return "ENOTDIR";
    case ENOTEMPTY: return "ENOTEMPTY";
  }
  snprintf(number, sizeof number, "error %d", errno);
  return number;
}

static const char *top;

static const char *in_top(const char *path) {
  static char text[ROOM];
  snprintf(text, sizeof text, "%s/%s", top, path);
  return text;
}
static int make(const char *path) {
  FILE *file = fopen(path, "w");
  if (!file) return -1;
  fputs(path, file);
  return fclose(file);
}
/* Each file says the path by which it was made. */
static void show(const char *path) {
  char text[ROOM] = "";
  FILE *file = fopen(path, "r");
  if (file) {
    if (!fgets(text, sizeof text, file)) strcpy(text, reason());
    fclose(file);
  }
  printf("%s: %s\n", path, file ? text : reason());
}
static void show_in_top(const char *path) {
  char text[ROOM] = "";
  int fd = open(in_top(path), O_RDONLY);
  if (fd < 0 || read(fd, text, sizeof text - 1) < 0) strcpy(text, reason());
  if (fd >= 0) close(fd);
  printf("/%s: %s\n", path, text);
}
static void where(void) {
  char text[ROOM];
  if (!getcwd(text, sizeof text)) {
    printf("getcwd: %s\n", reason());
    return;
  }
  printf("in %s\n", strncmp(text, top, strlen(top)) == 0 ? text + strlen(top) : text);
}
static void go(const char *path) {
  if (chdir(path) != 0) printf("%s: %s; ", path, reason());
  where();
}
static void go_in_top(const char *path) {
  if (chdir(in_top(path)) != 0) printf("/%s: %s; ", path, reason());
  where();
}
static void type(const char *path) {
  struct stat found;
  const char *kind = "other";
  if (lstat(path, &found) != 0) kind = reason();
  else if (S_ISLNK(found.st_mode)) kind = "link";
  else if (S_ISDIR(found.st_mode)) kind = "directory";
  else if (S_ISREG(found.st_mode)) kind = "file";
  printf("lstat %s: %s\n", path, kind);
}

static void parents_of_links(void) {
  puts("-- parents of links");
  show("near/../file");
  show_in_top("near/../file");
  show("near/.././../a/file");
  show("far/../file");
  show("a/up/../file");
  show("through");
  show("named");
  show("a////////////////////////////////////////////////////////////////..////through");
  show("a/b/chain/../file");
  show("a/file/../file");
  show("a/missing/../file");
  show("dangling/../file");
  show("near/../../../../../a/../missing");
  TRY(make("near/../made"));
  type("a/b/made");
  type("made");
  TRY(rename("near/../made", "far/../moved"));
  type("a/b/moved");
  TRY(link("near/../moved", "near/again"));
  type("a/b/c/again");
  TRY(unlink("near/../moved"));
  TRY(mkdir("near/../folder", 0755));
  TRY(symlink("file", "near/../folder/named"));
  type("near/../folder/named");
  TRY(unlink("near/../folder/named"));
  TRY(rmdir("near/../folder"));
  type("a/b/folder");
  int directory = open("a", O_RDONLY | O_DIRECTORY);
  TRY(faccessat(directory, "b/c/../moved", F_OK, 0));
  TRY(faccessat(directory, "nearer/../file", F_OK, 0));
  close(directory);
}
static void changes_of_folder(void) {
  puts("-- the working folder");
  go("near");
  show("../file");
  go("..");
  show("file");
  go_in_top("far/..");
  go_in_top("a/b/chain");
  go("..");
  go("../..");
  go("near/../../b/./chain/");
  go_in_top("");
  go("a/file");
  go("loop");
  go("near/missing");
  go("a/file/..");
}
static void renamed_folder(void) {
  puts("-- the working folder gets another name");
  TRY(mkdir("old", 0755));
  TRY(mkdir("old/in", 0755));
  go("old/in");
  TRY(rename("../in", "../inner"));
  where();
  TRY(rename(in_top("old"), "../../near/new"));
  where();
  TRY(make("file"));
  type("../../new/inner/file");
  TRY(rename("../../../../missing", "../../../../old"));
  where();
  TRY(rename("../inner", "../../file"));
  where();
  TRY(unlink("file"));
  go_in_top("");
  TRY(rmdir("near/new/inner"));
  TRY(rmdir("near/new"));
}
static void rights_from_elsewhere(void) {
  puts("-- rights, from a folder that the program was not given");
  TRY(chdir("/"));
  TRY(access(in_top("a/file"), F_OK));
  TRY(access(in_top("a/file"), R_OK));
  TRY(access(in_top("a/file"), R_OK | W_OK));
  TRY(access(in_top("a/"), R_OK));
  TRY(access(in_top("a/missing"), R_OK));
  go_in_top("");
}
static void absolute_links(void) {
  puts("-- absolute links");
  char text[ROOM] = "";
  ssize_t length = readlink("far", text, sizeof text - 1);
  printf("%d\n", length > 0 && strcmp(text, in_top("a/b/c")) == 0);
  show("far/file");
  show("absolute");
  go("far");
  go_in_top("");
  TRY(make("far/../by-absolute"));
  type("a/b/by-absolute");
  TRY(unlink("a/b/by-absolute"));
}
static void loops(void) {
  puts("-- loops");
  show("loop");
  show("loop/file");
  show("loop/../file");
  type("loop");
  show("ping");
  TRY(make("ping/new"));
  /* 40 links are allowed, and no more. */
  char name[8] = "a", next[8];
  for (int at = 0; at < 41; at++) {
    snprintf(next, sizeof next, "s%d", at);
    if (symlink(name, next) != 0) printf("%s: %s\n", next, reason());
    strcpy(name, next);
  }
  show("s39/file");
  show("s40/file");
  TRY(access("s39", F_OK));
  TRY(access("s40", F_OK));
}
static void slashes(void) {
  puts("-- slashes at the end");
  type("near");
  type("near/");
  type("near/.");
  type("near/..");
  type("a//");
  type("a/file/");
  type("named/");
  type("dangling/");
  TRY(access("a/", F_OK));
  TRY(access("a/file/", F_OK));
  TRY(access("a/file/.", F_OK));
  char text[ROOM];
  TRY(readlink("near/", text, sizeof text) > 0 ? 0 : -1);
  TRY(open("a/new/", O_WRONLY | O_CREAT, 0644) >= 0 ? 0 : -1);
  TRY(open("a/file/", O_RDONLY) >= 0 ? 0 : -1);
  type("a/new");
  TRY(unlink("a/file/"));
  TRY(unlink("near/"));
  TRY(rmdir("near/"));
  TRY(rmdir("a/."));
  TRY(rmdir("a/b/.."));
  TRY(mkdir("a/new/", 0755));
  TRY(mkdir("a/new/", 0755));
  TRY(mkdir("a/new/.", 0755));
  TRY(mkdir("a/none/.", 0755));
  TRY(rename("a/file/", "a/other"));
  TRY(rename("a/file", "a/other/"));
  TRY(rename("a/none/", "a/other/"));
  TRY(rename("a/new/.", "a/other"));
  TRY(rename("a/new/", "a/other/"));
  TRY(rmdir("a/other/"));
  TRY(symlink("file", "a/other/"));
  TRY(symlink("file", "a/b/"));
  TRY(link("a/file", "a/other/"));
  TRY(link("a/file/", "a/other"));
  type("a/other");
}
static void last_links(void) {
  puts("-- links at the end");
  TRY(make("dangling"));
  type("dangling");
  show("a/b/nothing");
  TRY(unlink("a/b/nothing"));
  TRY(open("dangling", O_WRONLY | O_CREAT | O_EXCL, 0644) >= 0 ? 0 : -1);
  TRY(open("near", O_RDONLY | O_NOFOLLOW) >= 0 ? 0 : -1);
  TRY(open("near", O_RDONLY | O_DIRECTORY | O_NOFOLLOW) >= 0 ? 0 : -1);
  TRY(open("near", O_RDONLY | O_DIRECTORY) >= 0 ? 0 : -1);
  TRY(rename("through", "a/b/c/through"));
  type("a/b/c/through");
  show("a/b/c/through");
  TRY(unlink("a/b/c/through"));
}
static void names_without_text(void) {
  puts("-- names that are not text");
  TRY(mkdir("a/\xff\xfe", 0755));
  TRY(mkdir("a/\xff\xfe/\x80", 0755));
  TRY(symlink("\xff\xfe/\x80", "a/\xc3"));
  TRY(make("a/\xc3/../\xe2\x82"));
  type("a/\xff\xfe/\xe2\x82");
  go("a/\xc3");
  go("..");
  show("\xe2\x82");
  go_in_top("");
}

int main(int count, char **args) {
  if (count != 2 || chdir(args[1]) != 0) return 2;
  top = args[1];
  /* a/file, a/b/file and a/b/c/file, so that a wrong parent is seen. */
  TRY(make("file"));
  TRY(make("a/file"));
  TRY(make("a/b/file"));
  TRY(make("a/b/c/file"));
  TRY(symlink("a/b/c", "near"));
  TRY(symlink("b/c", "a/nearer"));
  TRY(symlink("near/../file", "through"));
  TRY(symlink("a/file/", "named"));
  TRY(symlink("near/../nothing", "dangling"));
  TRY(symlink("loop", "loop"));
  TRY(symlink("pong", "ping"));
  TRY(symlink("ping", "pong"));
  parents_of_links();
  changes_of_folder();
  renamed_folder();
  rights_from_elsewhere();
  absolute_links();
  loops();
  slashes();
  last_links();
  names_without_text();
  return 0;
}

/* Where `posix_spawnp` and `execvp` look along PATH, and what they say when nothing there can start. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static const char *error_name(int error) {
  switch (error) {
    case EACCES: return "EACCES";
    case ELOOP: return "ELOOP";
    case ENAMETOOLONG: return "ENAMETOOLONG";
    case ENOENT: return "ENOENT";
    case ENOTDIR: return "ENOTDIR";
    default: return strerror(error);
  }
}
static void put(const char *path, mode_t mode, const char *script) {
  ssize_t bytes = strlen(script);
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0 || write(fd, script, bytes) != bytes || fchmod(fd, mode) != 0) exit(1);
  close(fd);
}


static int execs;
static void search(const char *what, const char *path, const char *name) {
  char *line[] = {"tool", NULL};
  pid_t child;
  printf("%s: ", what);
  fflush(stdout);
  setenv("PATH", path, 1);
  if (!execs) {
    int error = posix_spawnp(&child, name, NULL, NULL, line, environ);
    if (error == 0) waitpid(child, NULL, 0);
    else printf("%s\n", error_name(error));
    return;
  }
  child = fork();
  if (child == 0) {
    execvp(name, line);
    printf("%s\n", error_name(errno));
    fflush(stdout);
    _exit(0);
  }
  waitpid(child, NULL, 0);
}

int main(int count, char **args) {
  static const char prints[] = "#!/bin/sh\necho $0\n";
  static const struct {
    const char *path, *name;
  } searches[] = {
      {"none:good", "tool"},    {"file:good", "tool"},  {"shut:good", "tool"},   {"good:shut", "tool"},
      {"folder:good", "tool"},  {"none", "tool"},       {"file", "tool"},        {"file:none", "tool"},
      {"none:file", "tool"},    {"shut:none", "tool"},  {"none:shut:file", "tool"}, {"closed:none", "tool"},
      {"closed:good", "tool"},  {"folder:none", "tool"}, {"circle:good", "tool"}, {"none:circle", "tool"},
      {"", "tool"},             {"none", "good/tool"},  {"good", "file/tool"},
      /* The interpreter of these scripts is missing, is looked for in a file, or may not run. */
      {"lost:good", "tool"},    {"lost:none", "tool"},  {"behind:good", "tool"}, {"behind", "tool"},
      {"barred:good", "tool"},  {"barred:none", "tool"},
  };
  /* An entry that is too long for a path, and a name that is too long for a file. */
  static char long_path[4096 + sizeof ":good"], long_name[256 + 1];
  char what[64];
  execs = count > 1 && strcmp(args[1], "execvp") == 0;
  static const char *const folders[] = {"good", "shut", "folder", "folder/tool", "closed", "circle", "lost", "behind", "barred"};
  for (size_t at = 0; at < sizeof folders / sizeof folders[0]; at++) mkdir(folders[at], 0755);
  put("file", 0755, prints);
  put("good/tool", 0755, prints);
  put("shut/tool", 0644, prints);
  put("closed/tool", 0755, prints);
  put("lost/tool", 0755, "#!none/sh\n");
  put("behind/tool", 0755, "#!file/sh\n");
  put("barred/tool", 0755, "#!shut/tool\n");
  symlink("tool", "circle/tool");
  chmod("closed", 0);
  for (size_t at = 0; at < sizeof searches / sizeof searches[0]; at++) {
    snprintf(what, sizeof what, "PATH=%s %s", searches[at].path, searches[at].name);
    search(what, searches[at].path, searches[at].name);
  }
  memset(long_name, 'n', 256);
  search("a name that is too long", "none", long_name);
  memset(long_path, 'd', 4096);
  strcpy(long_path + 4096, ":good");
  search("an entry that is too long, then good", long_path, "tool");
  long_path[4096] = 0;
  /* `execvp` of Linux sets no errno here. */
  if (!execs) search("only an entry that is too long", long_path, "tool");
  chmod("closed", 0755);
  return 0;
}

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
static void put(const char *path, mode_t mode) {
  static const char script[] = "#!/bin/sh\necho $0\n";
  ssize_t bytes = sizeof script - 1;
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0 || write(fd, script, bytes) != bytes || fchmod(fd, mode) != 0) exit(1);
  close(fd);
}

int main(int count, char **args) {
  static const struct {
    const char *path, *name;
  } searches[] = {
      {"none:good", "tool"},    {"file:good", "tool"},  {"shut:good", "tool"},   {"good:shut", "tool"},
      {"folder:good", "tool"},  {"none", "tool"},       {"file", "tool"},        {"file:none", "tool"},
      {"none:file", "tool"},    {"shut:none", "tool"},  {"none:shut:file", "tool"}, {"closed:none", "tool"},
      {"closed:good", "tool"},  {"folder:none", "tool"}, {"circle:good", "tool"}, {"none:circle", "tool"},
      {"", "tool"},             {"none", "good/tool"},  {"good", "file/tool"},
  };
  int execs = count > 1 && strcmp(args[1], "execvp") == 0;
  mkdir("good", 0755);
  mkdir("shut", 0755);
  mkdir("folder", 0755);
  mkdir("folder/tool", 0755);
  mkdir("closed", 0755);
  mkdir("circle", 0755);
  put("file", 0755);
  put("good/tool", 0755);
  put("shut/tool", 0644);
  put("closed/tool", 0755);
  symlink("tool", "circle/tool");
  chmod("closed", 0);
  for (size_t at = 0; at < sizeof searches / sizeof searches[0]; at++) {
    char *line[] = {"tool", NULL};
    pid_t child;
    printf("PATH=%s %s: ", searches[at].path, searches[at].name);
    fflush(stdout);
    setenv("PATH", searches[at].path, 1);
    if (!execs) {
      int error = posix_spawnp(&child, searches[at].name, NULL, NULL, line, environ);
      if (error == 0) waitpid(child, NULL, 0);
      else printf("%s\n", error_name(error));
      continue;
    }
    child = fork();
    if (child == 0) {
      execvp(searches[at].name, line);
      printf("%s\n", error_name(errno));
      fflush(stdout);
      _exit(0);
    }
    waitpid(child, NULL, 0);
  }
  chmod("closed", 0755);
  return 0;
}

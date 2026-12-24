/* The name of a socket in a folder: what it is, and what can't be done with it. */
#include "common.h"
#include <dirent.h>
#include <signal.h>

enum { OTHERS = 300 };
static int serve(const char *path) { return listening(at_path(path), 4); }
static struct stat status_of(const char *path) {
  struct stat status;
  must(lstat(path, &status), path);
  return status;
}

static void kind(void) {
  umask(027);
  serve("s");
  struct stat status = status_of("s");
  printf("a socket %d, size %d, links %d, mode %o\n", S_ISSOCK(status.st_mode), (int)status.st_size,
         (int)status.st_nlink, (unsigned)status.st_mode & 07777);
}
static void no_file(void) {
  int server = serve("s");
  int other = socket_of(AF_UNIX, SOCK_STREAM);
  printf("bind again: %s\n", answer(bind_to(other, at_path("s"))));
  printf("create it: %s, a folder: %s\n", answer(open("s", O_CREAT | O_EXCL | O_RDWR, 0600)), answer(mkdir("s", 0700)));
  printf("truncate: %s\n", answer(truncate("s", 1)));
  printf("another name for it: %s, ", answer(link("s", "t")));
  printf("the same node %d, links %d\n", status_of("s").st_ino == status_of("t").st_ino, (int)status_of("s").st_nlink);
  int client = must(connected(at_path("t")), "connect by the other name");
  tell(client, 'x');
  printf("its listener hears: %c\n", hear(must(accept(server, NULL, NULL), "accept")));
}
static void not_opened(void) {
  serve("s");
  printf("to read: %s, ", answer(open("s", O_RDONLY)));
  printf("to write: %s, ", answer(open("s", O_WRONLY)));
  printf("to create or write: %s\n", answer(open("s", O_CREAT | O_RDWR, 0600)));
}
/* So many files that the list comes in several pieces. */
static void in_a_list(void) {
  char name[16];
  for (int at = 0; at < OTHERS; at++) {
    snprintf(name, sizeof name, "file-%03d", at);
    close(must(open(name, O_CREAT | O_WRONLY, 0600), name));
    if (at == OTHERS / 2) serve("socket");
  }
  DIR *folder = opendir(".");
  int files = 0, sockets = 0;
  for (struct dirent *entry; (entry = readdir(folder));) {
    files += entry->d_type == DT_REG && strncmp(entry->d_name, "file-", 5) == 0;
    sockets += entry->d_type == DT_SOCK && strcmp(entry->d_name, "socket") == 0;
  }
  printf("files %d, sockets %d\n", files, sockets);
}
static void renamed(void) {
  int server = serve("old");
  ino_t node = status_of("old").st_ino;
  must(chmod("old", 0600), "chmod");
  must(rename("old", "new"), "rename");
  struct stat status = status_of("new");
  printf("the same node %d, a socket %d, mode %o, links %d\n", status.st_ino == node, S_ISSOCK(status.st_mode),
         (unsigned)status.st_mode & 07777, (int)status.st_nlink);
  printf("by the old name: %s\n", answer(connected(at_path("old"))));
  int client = must(connected(at_path("new")), "connect by the new name");
  tell(client, 'x');
  printf("by the new name its listener hears: %c\n", hear(must(accept(server, NULL, NULL), "accept")));
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "kind") == 0) kind();
  if (strcmp(scene, "no-file") == 0) no_file();
  if (strcmp(scene, "not-opened") == 0) not_opened();
  if (strcmp(scene, "list") == 0) in_a_list();
  if (strcmp(scene, "renamed") == 0) renamed();
  return 0;
}

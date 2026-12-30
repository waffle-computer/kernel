/* Which listener a name leads to. */
#include "common.h"
#include <signal.h>

/* Which one of the listeners gets the connection: it says a letter of its own. */
struct server {
  int fd;
  char letter;
};
static struct server serve(const char *path, char letter) { return (struct server){listening(at_path(path), 4), letter}; }
static void welcome(struct server server) {
  int fd = must(accept(server.fd, NULL, NULL), "accept");
  tell(fd, server.letter);
  close(fd);
}
static void reaches(const char *path, struct server server) {
  int fd = connected(at_path(path));
  if (fd < 0) {
    printf("%s: %s\n", path, error_name(errno));
    return;
  }
  /* The other listeners stay quiet, so a wrong one shows as an end without a letter. */
  if (!comes(server.fd, PATIENCE_MS)) {
    printf("%s: another listener\n", path);
    return;
  }
  welcome(server);
  printf("%s: %c\n", path, hear(fd));
  close(fd);
}
static void fails(const char *path) {
  int fd = connected(at_path(path));
  printf("%s: %s\n", path, fd < 0 ? error_name(errno) : "connected");
}
static void folder(const char *path) { must(mkdir(path, 0700), path); }
static void points(const char *from, const char *to) { must(symlink(to, from), from); }

static void through_links(void) {
  folder("deep");
  folder("deep/inner");
  points("alias", "deep/inner");
  /* `..` leaves the folder that the link leads to, and not the one that the link is in. */
  struct server server = serve("alias/../listener", 'a');
  struct stat status;
  printf("it is in deep: %d, and not here: %s\n", lstat("deep/listener", &status) == 0, answer(lstat("listener", &status)));
  points("link", "deep/listener");
  points("second", "link");
  points("round", "round");
  points("nowhere", "missing");
  reaches("link", server);
  reaches("second", server);
  reaches("alias/../listener", server);
  reaches("/work/deep/../deep/listener", server);
  fails("round");
  fails("nowhere");
  int other = socket_of(AF_UNIX, SOCK_STREAM);
  printf("bind to a link: %s, ", answer(bind_to(other, at_path("link"))));
  printf("to one that leads nowhere: %s\n", answer(bind_to(other, at_path("nowhere"))));
  must(chdir("deep/inner"), "chdir");
  reaches("../listener", server);
}
static void other_kinds(void) {
  close(must(open("file", O_CREAT | O_WRONLY, 0600), "file"));
  folder("folder");
  folder("closed");
  serve("closed/listener", 'c');
  must(chmod("closed", 0600), "chmod");
  serve("quiet", 'q');
  must(chmod("quiet", 0400), "chmod");
  int bound = socket_of(AF_UNIX, SOCK_STREAM);
  must(bind_to(bound, at_path("bound")), "bind");
  close(serve("gone", 'g').fd);
  const char *paths[] = {"file", "folder", "missing", "file/no", "closed/listener", "quiet", "bound", "gone"};
  for (size_t at = 0; at < sizeof paths / sizeof *paths; at++) fails(paths[at]);
  int other = socket_of(AF_UNIX, SOCK_STREAM);
  printf("bind below a file: %s, ", answer(bind_to(other, at_path("file/no"))));
  printf("in no folder: %s, ", answer(bind_to(other, at_path("missing/no"))));
  printf("in a closed one: %s\n", answer(bind_to(other, at_path("closed/no"))));
  must(chmod("closed", 0700), "chmod");
  must(bind_to(other, at_path("mine")), "bind after errors");
  printf("bind twice: %s\n", answer(bind_to(other, at_path("again"))));
}
static void renamed(void) {
  struct server first = serve("name", '1');
  must(rename("name", "moved"), "rename");
  struct server second = serve("name", '2');
  reaches("name", second);
  reaches("moved", first);
  close(first.fd);
  fails("moved");
  reaches("name", second);
}
static void unlinked(void) {
  struct server first = serve("name", '1');
  int before = must(connected(at_path("name")), "connect");
  int waits = must(connected(at_path("name")), "connect");
  int served = must(accept(first.fd, NULL, NULL), "accept");
  must(unlink("name"), "unlink");
  fails("name");
  tell(before, 'x');
  printf("a connection goes on: %c\n", hear(served));
  welcome(first);
  printf("one that waited is taken: %c\n", hear(waits));
  struct server second = serve("name", '2');
  reaches("name", second);
  close(second.fd);
  struct stat status;
  printf("the name stays when its socket is closed: %d\n", lstat("name", &status) == 0 && S_ISSOCK(status.st_mode));
  fails("name");
}
/* `/work`, `/tmp` and `/dev/shm` may be file systems of their own, where the same number is another file. */
static void several_places(void) {
  const char *paths[] = {"/work/one", "/tmp/one"};
  struct server servers[2];
  for (int at = 0; at < 2; at++) servers[at] = serve(paths[at], 'a' + at);
  for (int at = 1; at >= 0; at--) reaches(paths[at], servers[at]);
}
static int is_same(struct address one, struct address other) {
  return one.length == other.length && memcmp(&one.any, &other.any, one.length) == 0;
}
static void any_bytes(void) {
  struct address names[] = {nowhere("a\xff", 2), nowhere("a\xfe", 2), nowhere("a", 1), nowhere("a\0", 2),
                            nowhere("a\xef\xbf\xbd", 4)};
  enum { NAMES = sizeof names / sizeof *names };
  int servers[NAMES], right = 0, told = 0;
  for (int at = 0; at < NAMES; at++) servers[at] = listening(names[at], 1);
  for (int at = 0; at < NAMES; at++) {
    int client = must(connected(names[at]), "connect");
    right += comes(servers[at], AT_REST_MS);
    told += is_same(peer_of(client), names[at]) && is_same(name_of(servers[at]), names[at]);
  }
  printf("names in no folder that differ in a byte: %d of %d are reached, and %d told as they are\n", right, NAMES, told);
  int other = socket_of(AF_UNIX, SOCK_STREAM);
  printf("one that is taken: %s\n", answer(bind_to(other, names[0])));
  close(servers[0]);
  printf("and when its socket is closed: %s\n", answer(bind_to(other, names[0])));
}
static void bytes_in_a_path(void) {
  struct server first = serve("p\xff", '1'), second = serve("p\xfe", '2');
  int client = must(connected(at_path("p\xff")), "connect");
  welcome(first);
  printf("a path with a byte that is no text: %c, ", hear(client));
  client = must(connected(at_path("p\xfe")), "connect");
  welcome(second);
  printf("and another: %c\n", hear(client));
}
static void longest(void) {
  enum { ROOM = sizeof((struct sockaddr_un){}).sun_path };
  struct address full = {.local = {.sun_family = AF_UNIX}, .length = sizeof(struct sockaddr_un)};
  memset(full.local.sun_path, 'n', ROOM);
  int server = socket_of(AF_UNIX, SOCK_STREAM);
  printf("room for %d bytes. A name that fills it: %s, ", ROOM, answer(bind_to(server, full)));
  must(listen(server, 1), "listen");
  printf("connect: %s\n", connected(full) < 0 ? error_name(errno) : "0");
  struct address more = full;
  more.length++;
  int other = socket_of(AF_UNIX, SOCK_STREAM);
  printf("an address that is longer: %s\n", answer(bind_to(other, more)));
  char path[ROOM + 1];
  memset(path, 'n', ROOM);
  path[ROOM] = 0;
  printf("a file of that name is there: %d\n", access(path, F_OK) == 0);
}

static void attributes(void) {
  const struct timespec times[] = {{123, 456}, {789, 123}};
  int fd = socket_of(AF_UNIX, SOCK_STREAM);
  must(fchmod(fd, 0660), "fchmod before bind");
  umask(0027);
  must(bind_to(fd, at_path("endpoint")), "bind");
  int copy = must(dup(fd), "dup");
  must(fchmod(copy, 0610), "fchmod copy");
  must(futimens(copy, times), "futimens");
  struct stat file, socket;
  must(stat("endpoint", &file), "stat");
  must(unlink("endpoint"), "unlink");
  must(fstat(fd, &socket), "fstat");
  printf("path %o, descriptor %o, times %d\n", file.st_mode & 0777, socket.st_mode & 0777,
         socket.st_atim.tv_sec == 123 && socket.st_atim.tv_nsec == 456 &&
             socket.st_mtim.tv_sec == 789 && socket.st_mtim.tv_nsec == 123);
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "attributes") == 0) attributes();
  if (strcmp(scene, "links") == 0) through_links();
  if (strcmp(scene, "kinds") == 0) other_kinds();
  if (strcmp(scene, "renamed") == 0) renamed();
  if (strcmp(scene, "unlinked") == 0) unlinked();
  if (strcmp(scene, "places") == 0) several_places();
  if (strcmp(scene, "bytes") == 0) any_bytes();
  if (strcmp(scene, "path-bytes") == 0) bytes_in_a_path();
  if (strcmp(scene, "longest") == 0) longest();
  return 0;
}

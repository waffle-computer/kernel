/* The files of `/proc` that speak of the whole machine. */
#include "common.h"
#include <signal.h>

static const char *const files[] = {"uptime", "loadavg", "stat", "meminfo", "cpuinfo", "sys/kernel/osrelease"};
enum { FILES = sizeof files / sizeof *files };
static const char *path_at(const char *name) {
  static char path[64];
  snprintf(path, sizeof path, "/proc/%s", name);
  return path;
}

static void modes(char **args) {
  (void)args;
  static char text[TEXT];
  for (int at = 0; at < FILES; at++) {
    struct stat about;
    const char *path = path_at(files[at]);
    must(stat(path, &about), path);
    printf("%s: mode %o, size %d, links %d, has text: %d, ", files[at], about.st_mode & 07777, (int)about.st_size,
           (int)about.st_nlink, read_path(path, text, sizeof text) > 0);
    printf("writing it: %s\n", answer(open(path, O_WRONLY)));
  }
}
static void ends(char **args) {
  (void)args;
  for (int at = 0; at < FILES; at++) {
    int fd = (int)must(open(path_at(files[at]), O_RDONLY), files[at]);
    printf("%s: %s\n", files[at], answer(lseek(fd, 0, SEEK_END)));
    close(fd);
  }
}
static void folders(char **args) {
  (void)args;
  static const char *const names[] = {"sys", "sys/kernel", "sys/kernel/pid_max"};
  for (int at = 0; at < 3; at++) {
    struct stat about;
    must(stat(path_at(names[at]), &about), names[at]);
    printf("%s: folder %d, mode %o, links %d\n", names[at], S_ISDIR(about.st_mode), about.st_mode & 07777, (int)about.st_nlink);
  }
}
/* Whatever ours says is said as Linux says it: these names in this order, and each number ends in the same column. */
static void memory(char **args) {
  (void)args;
  static const char *const order[] = {"MemTotal", "MemFree", "MemAvailable", "Buffers", "Cached", "SwapCached", "Active",
                                      "Inactive", "SwapTotal", "SwapFree", "Shmem", "Slab"};
  static char text[TEXT];
  read_path("/proc/meminfo", text, sizeof text);
  const char *last = text;
  for (size_t at = 0; at < sizeof order / sizeof *order; at++) {
    char label[24];
    snprintf(label, sizeof label, "\n%s:", order[at]);
    const char *line = at == 0 ? text : strstr(text, label);
    if (!line) continue;
    if (line < last) printf("%s is out of order\n", order[at]);
    last = line;
    if (*line == '\n') line++;
    if (strcspn(line, "\n") != 27 || strncmp(line + 24, " kB", 3) != 0) printf("%s has another form\n", order[at]);
  }
  long total = atol(field_of(text, "MemTotal:")), free_now = atol(field_of(text, "MemFree:"));
  long available = atol(field_of(text, "MemAvailable:"));
  printf("begins with MemTotal: %d, free within the total: %d, available too: %d\n", strncmp(text, "MemTotal:", 9) == 0,
         free_now > 0 && free_now <= total, available > 0 && available <= total);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"modes", modes}, {"ends", ends}, {"folders", folders}, {"memory", memory}, {0}}, args);
}

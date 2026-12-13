#include <cassert>
#include <cerrno>
#include <fcntl.h>
#include <filesystem>
#include <fstream>
#include <spawn.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

namespace fs = std::filesystem;

void inherited(int control, int directory) {
  struct stat info;
  assert(fstat(control, &info) == 0 && S_ISREG(info.st_mode));
  char byte;
  assert(read(control, &byte, 1) == 1 && byte == 's');
  errno = 0;
  assert(fstat(directory, &info) == -1 && errno == EBADF);
}

// directory_iterator has no native_handle. Match the live descriptor to the
// directory we just created, without assuming a particular allocation order.
int directory_fd(const char *path) {
  struct stat expected;
  assert(stat(path, &expected) == 0);
  constexpr int scan_limit = 128;
  for (int fd = 0; fd < scan_limit; ++fd) {
    struct stat info;
    if (fstat(fd, &info) != 0 || !S_ISDIR(info.st_mode))
      continue;
    if (info.st_dev == expected.st_dev && info.st_ino == expected.st_ino)
      return fd;
  }
  return -1;
}

void check_spawn(char *path) {
  int control = open("input", O_RDONLY);
  assert(control >= 0 && fcntl(control, F_GETFD) == 0);
  assert(directory_fd("tree") == -1);
  fs::directory_iterator live("tree");
  assert(live != fs::directory_iterator{});
  int directory = directory_fd("tree");
  assert(directory >= 0 && fcntl(directory, F_GETFD) == FD_CLOEXEC);

  auto keep = std::to_string(control);
  auto drop = std::to_string(directory);
  char *args[] = {path, keep.data(), drop.data(), nullptr};
  char *env[] = {nullptr};
  pid_t pid;
  assert(posix_spawn(&pid, path, nullptr, nullptr, args, env) == 0);
  int status;
  assert(waitpid(pid, &status, 0) == pid);
  assert(WIFEXITED(status) && WEXITSTATUS(status) == 0);
  assert(directory_fd("tree") == directory);
  char next;
  assert(read(control, &next, 1) == 1 && next == 'e');
  assert(close(control) == 0);
}

void filesystem_test(char *path) {
  assert(fs::create_directories("tree/nested"));
  const char *file = "tree/nested/file";
  std::fstream stream(file, std::ios::out | std::ios::in | std::ios::trunc);
  stream << "data";
  stream.seekg(0);
  std::string contents;
  stream >> contents;
  assert(contents == "data");
  stream.close();
  fs::permissions(file, fs::perms::owner_read);
  assert((fs::status(file).permissions() & fs::perms::mask) ==
         fs::perms::owner_read);
  check_spawn(path);
  assert(fs::remove_all("tree") == 3 && !fs::exists("tree"));
}

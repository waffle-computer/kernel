#include <cassert>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <random>
#include <stdexcept>
#include <string_view>
#include <thread>
#include <typeinfo>

static_assert(__cplusplus >= 202002L);
void raise_error();
void filesystem_test(char *path);
void inherited(int control, int directory);

struct Startup {
  std::filesystem::path cwd = std::filesystem::current_path();
  std::string note;
  bool completed = false;

  Startup() { std::ifstream("input") >> note; }
  ~Startup() {
    if (completed)
      std::ofstream("after") << note << " finished";
  }
} startup;

void rethrow() {
  try {
    raise_error();
  } catch (const std::runtime_error &error) {
    assert(std::string_view(error.what()) == "cross-TU");
    bool inner_caught = false;
    try {
      throw std::logic_error("inner");
    } catch (const std::logic_error &inner) {
      assert(std::string_view(inner.what()) == "inner");
      assert(std::string_view(error.what()) == "cross-TU");
      inner_caught = true;
    }
    assert(inner_caught);
    assert(std::string_view(error.what()) == "cross-TU");
    throw;
  }
}

struct Base {
  virtual ~Base() = default;
};
struct Derived : Base {};

void check_types(Base &value, Base &other) {
  assert(typeid(value) == typeid(Derived));
  assert(dynamic_cast<Derived *>(&value));
  assert(!dynamic_cast<Derived *>(&other));
  try {
    (void)dynamic_cast<Derived &>(other);
    assert(false);
  } catch (const std::bad_cast &) {
  }
}

void library_test() {
  using namespace std::chrono;
  const auto before = steady_clock::now();
  assert(system_clock::now().time_since_epoch() > 0s);
  std::random_device entropy;
  const auto sample = entropy();
  assert(sample >= entropy.min() && sample <= entropy.max());
  const auto elapsed = steady_clock::now() - before;
  assert(elapsed >= 0s);
  const auto later = duration_cast<milliseconds>(elapsed + 2s);
  assert(later - duration_cast<milliseconds>(elapsed) == 2000ms);
  std::mutex mutex;
  std::once_flag flag;
  int count = 0;
  for (int i = 0; i < 2; ++i) {
    std::lock_guard guard(mutex);
    std::call_once(flag, [&] { ++count; });
  }
  assert(count == 1);
#ifdef SINGLE_THREADED
  try {
    std::thread([] {}).join();
    assert(false);
  } catch (const std::system_error &error) {
    assert(error.code() == std::errc::not_supported);
  }
#endif
}

int main(int argc, char **argv) {
  if (argc == 3) {
    inherited(std::stoi(argv[1]), std::stoi(argv[2]));
    return 0;
  }
  if (argc > 1)
    raise_error();
  assert(startup.cwd == std::filesystem::current_path());
  assert(startup.note == "seed");
  try {
    rethrow();
    assert(false);
  } catch (const std::runtime_error &error) {
    std::cerr << error.what() << '\n';
  }
  Derived derived;
  Base base;
  check_types(derived, base);
  library_test();
  filesystem_test(argv[0]);
  std::cout << "features ok\n";
  startup.completed = true;
}

cmake_minimum_required(VERSION 3.31)
project(conformance LANGUAGES C CXX)
add_compile_options(-O1 -UNDEBUG)

if(NOT WAFFLE_EXCEPTIONS)
  add_executable(noeh noeh.cpp)
  target_link_options(noeh PRIVATE -Wl,-Map=noeh.map)
  return()
endif()

add_executable(features features.cpp throw.cpp filesystem.cpp)
add_executable(mixed mixed.cpp jump.c)
add_executable(lto mixed.cpp jump.c)
target_compile_options(lto PRIVATE -flto)
target_link_options(lto PRIVATE -flto)

# Negative control. The later -mllvm value overrides the toolchain's standard EH lowering.
add_executable(legacy legacy.cpp)
target_compile_options(legacy PRIVATE "SHELL:-mllvm -wasm-use-legacy-eh=true")
if(WAFFLE_TARGET STREQUAL "wasm32-wasip1-threads")
  add_executable(threads threads.cpp)
else()
  target_compile_definitions(features PRIVATE SINGLE_THREADED)
endif()

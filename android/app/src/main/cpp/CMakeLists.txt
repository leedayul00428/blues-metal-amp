cmake_minimum_required(VERSION 3.22.1)
project(evoamp LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_library(evoamp SHARED
    aaudio_engine.cpp
    jni_bridge.cpp
)

target_compile_options(evoamp PRIVATE
    -O3
    -fno-math-errno
    -fno-trapping-math
    -fno-exceptions
    -fno-rtti
    -Wall
    -Wextra
)

# Android 15/16 (Galaxy Tab S12) 16 KB ELF page alignment requirement
target_link_options(evoamp PRIVATE
    -Wl,-z,max-page-size=16384
)

find_library(log-lib log)
find_library(aaudio-lib aaudio)

target_link_libraries(evoamp
    ${aaudio-lib}
    ${log-lib}
)

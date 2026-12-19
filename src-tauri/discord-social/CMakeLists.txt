cmake_minimum_required(VERSION 3.21)
project(MonolithDiscordSocialAdapter LANGUAGES CXX)

if(NOT WIN32 OR NOT MSVC OR NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
  message(FATAL_ERROR "This optional Discord bridge requires Windows x64 MSVC.")
endif()
if(NOT DEFINED MONOLITH_DISCORD_SDK_ROOT OR NOT IS_ABSOLUTE "${MONOLITH_DISCORD_SDK_ROOT}")
  message(FATAL_ERROR "Set MONOLITH_DISCORD_SDK_ROOT to the extracted official C++ SDK directory.")
endif()
set(_header "${MONOLITH_DISCORD_SDK_ROOT}/include/discordpp.h")
set(_library "${MONOLITH_DISCORD_SDK_ROOT}/lib/release/discord_partner_sdk.lib")
set(_runtime "${MONOLITH_DISCORD_SDK_ROOT}/bin/release/discord_partner_sdk.dll")
foreach(_file IN ITEMS "${_header}" "${_library}" "${_runtime}")
  if(NOT EXISTS "${_file}")
    message(FATAL_ERROR "Missing expected official Social SDK artifact: ${_file}")
  endif()
endforeach()
set(MONOLITH_DISCORD_APPLICATION_ID "1583610062252015788" CACHE STRING "Public MONOLITH Discord Application ID")
if(NOT MONOLITH_DISCORD_APPLICATION_ID STREQUAL "1583610062252015788")
  message(FATAL_ERROR "The public Discord Application ID does not match MONOLITH.")
endif()
add_library(monolith_discord_social SHARED bridge.cpp)
target_compile_definitions(monolith_discord_social PRIVATE "MONOLITH_DISCORD_APPLICATION_ID=${MONOLITH_DISCORD_APPLICATION_ID}ULL")
target_compile_features(monolith_discord_social PRIVATE cxx_std_20)
target_include_directories(monolith_discord_social PRIVATE "${MONOLITH_DISCORD_SDK_ROOT}/include")
target_link_libraries(monolith_discord_social PRIVATE "${_library}")
# No auto-download, runtime copying, package or installer changes.

set_property(TARGET monolith_discord_social PROPERTY MSVC_RUNTIME_LIBRARY MultiThreaded)
option(BUILD_TESTING "Build the opt-in offline Discord SDK smoke test" OFF)
if(BUILD_TESTING)
  enable_testing()
  add_executable(monolith_discord_offline_smoke offline-smoke.cpp)
  set_target_properties(monolith_discord_offline_smoke PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/offline-smoke"
    MSVC_RUNTIME_LIBRARY MultiThreaded
  )
  target_compile_features(monolith_discord_offline_smoke PRIVATE cxx_std_20)
  target_include_directories(monolith_discord_offline_smoke PRIVATE "${MONOLITH_DISCORD_SDK_ROOT}/include")
  target_compile_definitions(monolith_discord_offline_smoke PRIVATE "MONOLITH_DISCORD_APPLICATION_ID=${MONOLITH_DISCORD_APPLICATION_ID}ULL")
  target_link_libraries(monolith_discord_offline_smoke PRIVATE "${_library}")
  add_custom_command(TARGET monolith_discord_offline_smoke POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_if_different "${_runtime}" "$<TARGET_FILE_DIR:monolith_discord_offline_smoke>"
    VERBATIM
  )
  add_test(NAME monolith_discord_offline_smoke COMMAND monolith_discord_offline_smoke)
endif()

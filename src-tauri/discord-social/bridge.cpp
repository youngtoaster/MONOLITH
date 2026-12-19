#include "join_contract.hpp"
#include "launch_command.hpp"
#define DISCORDPP_IMPLEMENTATION
#include "discordpp.h"
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <utility>
#include <memory>
#include <optional>
#include <string>
#if defined(_WIN32)
#include <windows.h>
#endif

using namespace std::chrono_literals;
using monolith::discord::join_ticket;
using monolith::discord::party_id;
namespace {
using Clock = std::chrono::steady_clock;
constexpr std::uint64_t app_id = 1583610062252015788ULL;
#ifdef MONOLITH_DISCORD_APPLICATION_ID
static_assert(MONOLITH_DISCORD_APPLICATION_ID == app_id, "Discord App ID does not match MONOLITH");
#endif
// Discord documents a quoted Windows executable followed by fixed arguments.
// Do not dispatch through an OS URI association that another app can own.
std::optional<std::string> current_launch_command() {
#if defined(_WIN32)
    std::wstring image(32768, L'\0');
    const auto chars = GetModuleFileNameW(nullptr, image.data(), static_cast<DWORD>(image.size()));
    if (chars == 0 || chars >= image.size()) return std::nullopt;
    image.resize(chars);
    const auto command = monolith::discord::make_native_launch_command(image);
    if (!command) return std::nullopt;
    const auto wide_length = static_cast<int>(command->size());
    const auto bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, command->data(), wide_length,
                                          nullptr, 0, nullptr, nullptr);
    if (bytes <= 0 || bytes >= 32767) return std::nullopt;
    std::string utf8(static_cast<std::size_t>(bytes), '\0');
    if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, command->data(), wide_length,
                            utf8.data(), bytes, nullptr, nullptr) != bytes) return std::nullopt;
    return utf8;
#else
    return std::nullopt;
#endif
}
struct State {
    discordpp::Client client;
    std::optional<std::string> pending;
    Clock::time_point pending_until{};
    Clock::time_point presence_until{};
    bool started = false;
    bool ready = false;
    bool publishing = false;
    int activity_status = 0;
    bool failed = false;
    std::uint64_t revision = 0;
};
std::shared_ptr<State> current;
discordpp::Activity make_activity(int occupancy, std::string_view party, std::string_view ticket) {
    discordpp::Activity activity{};
    activity.SetType(discordpp::ActivityTypes::Playing);
    activity.SetDetails("MONOLITH Studio Session");
    activity.SetState(std::to_string(occupancy) + "/6 collaborators");
    if (!ticket.empty()) {
        discordpp::ActivityParty group{};
        group.SetId(std::string(party));
        group.SetCurrentSize(occupancy);
        group.SetMaxSize(6);
        group.SetPrivacy(discordpp::ActivityPartyPrivacy::Private);
        activity.SetParty(group);
        discordpp::ActivitySecrets secrets{};
        secrets.SetJoin(std::string(ticket));
        activity.SetSecrets(secrets);
        activity.SetSupportedPlatforms(discordpp::ActivityGamePlatforms::Desktop);
    }
    return activity;
}
void clear(State &state) {
    ++state.revision;
    state.activity_status = 0;
    state.presence_until = {};
    if (state.publishing) {
        state.publishing = false;
        state.client.ClearRichPresence();
    }
}
}

#if defined(_WIN32)
#define MONOLITH_EXPORT extern "C" __declspec(dllexport)
#else
#define MONOLITH_EXPORT extern "C" __attribute__((visibility("default")))
#endif
// All entry points must run on a single designated application thread.
// Prepare registers on the local machine but does not authenticate or connect.
// The application must still gate its use, and Begin must require consent.
MONOLITH_EXPORT bool MonolithDiscordPrepareV1() noexcept try {
    if (current) return !current->failed;
    const auto launch_command = current_launch_command();
    if (!launch_command) return false;
    auto state = std::make_shared<State>();
    current = state;
    auto weak = std::weak_ptr<State>(state);
    state->client.SetApplicationId(app_id);
    state->client.SetActivityJoinCallback([weak](std::string secret) {
        if (auto s = weak.lock(); s && join_ticket(secret)) {
            s->pending = std::move(secret);
            s->pending_until = Clock::now() + 90s;
        }
    });
    if (!state->client.RegisterLaunchCommand(app_id, *launch_command)) {
        current.reset();
        return false;
    }
    state->client.SetStatusChangedCallback([weak](auto status, auto error, auto) {
        if (auto s = weak.lock()) {
            s->ready = status == discordpp::Client::Status::Ready;
            if (!s->ready) clear(*s);
            if (error != discordpp::Client::Error::None) s->failed = true;
        }
    });
    return true;
} catch (...) { current.reset(); return false; }

MONOLITH_EXPORT bool MonolithDiscordBeginV1() noexcept try {
    if (!MonolithDiscordPrepareV1() || current->started) return false;
    auto state = current;
    const auto weak = std::weak_ptr<State>(state);
    state->started = true;
    const auto verifier = state->client.CreateAuthorizationCodeVerifier();
    discordpp::AuthorizationArgs args;
    args.SetClientId(app_id);
    args.SetScopes(discordpp::Client::GetDefaultPresenceScopes());
    args.SetCodeChallenge(verifier.Challenge());
    state->client.Authorize(args, [weak, verifier](auto result, auto code, auto redirect) {
        auto s = weak.lock();
        if (!s) return;
        if (!result.Successful()) { s->failed = true; return; }
        s->client.GetToken(app_id, code, verifier.Verifier(), redirect,
            [weak](auto token_result, auto access, auto, auto token_type, auto, auto) {
                auto active = weak.lock();
                if (!active) return;
                if (!token_result.Successful()) { active->failed = true; return; }
                active->client.UpdateToken(token_type, access, [weak](auto update) {
                    auto ready = weak.lock();
                    if (!ready) return;
                    if (update.Successful()) ready->client.Connect();
                    else ready->failed = true;
                });
            });
    });
    return true;
} catch (...) { current.reset(); return false; }

MONOLITH_EXPORT int MonolithDiscordTickV1() noexcept try {
    discordpp::RunCallbacks();
    if (!current) return 0;
    if (current->publishing && current->presence_until != Clock::time_point{} &&
        Clock::now() >= current->presence_until) clear(*current);
    if (current->pending && Clock::now() >= current->pending_until) current->pending.reset();
    return current->failed ? -1 : (current->ready ? 1 : 0);
} catch (...) { return -1; }

MONOLITH_EXPORT bool MonolithDiscordPublishV1(const char* party, std::size_t party_len,
                                             const char* ticket, std::size_t ticket_len,
                                             int occupancy, int remaining_seconds) noexcept try {
    if (!current || !current->ready || current->failed || occupancy < 1 || occupancy > 6) return false;
    const bool generic = !party && !ticket && party_len == 0 && ticket_len == 0 && remaining_seconds == 0;
    if (!generic && (!party || !ticket || party_len != 36 || ticket_len != 36 ||
        occupancy >= 6 || remaining_seconds < 1 || remaining_seconds > 90 ||
        !party_id({party, party_len}) || !join_ticket({ticket, ticket_len}))) return false;
    auto activity = make_activity(occupancy,
        generic ? std::string_view{} : std::string_view{party, party_len},
        generic ? std::string_view{} : std::string_view{ticket, ticket_len});
    const auto revision = ++current->revision;
    current->publishing = true;
    current->activity_status = 1;
    current->presence_until = generic ? Clock::time_point{} : Clock::now() + std::chrono::seconds(remaining_seconds);
    const auto weak = std::weak_ptr<State>(current);
    current->client.UpdateRichPresence(activity, [weak, revision](auto result) {
        if (auto s = weak.lock(); s && s->revision == revision) {
            if (result.Successful()) s->activity_status = 2;
            else {
                clear(*s);
                s->activity_status = -1;
            }
        }
    });
    return true;
} catch (...) { return false; }

// 0 inactive, 1 awaiting provider response, 2 accepted, -1 rejected.
MONOLITH_EXPORT int MonolithDiscordActivityStatusV1() noexcept {
    return current ? current->activity_status : 0;
}

MONOLITH_EXPORT std::size_t MonolithDiscordTakeV1(char* out, std::size_t capacity) noexcept try {
    if (!current || !current->ready || current->failed || !current->pending || !out || capacity < 36) return 0;
    if (Clock::now() >= current->pending_until) { current->pending.reset(); return 0; }
    current->pending->copy(out, current->pending->size());
    auto written = current->pending->size();
    current->pending.reset();
    return written; // no terminator; local consent + trusted-server redemption still required
} catch (...) { return 0; }

MONOLITH_EXPORT void MonolithDiscordClearV1() noexcept try {
    if (current) clear(*current);
} catch (...) {}

MONOLITH_EXPORT void MonolithDiscordEndV1() noexcept try {
    auto state = std::move(current);
    if (!state) return;
    clear(*state);
    state->pending.reset();
    state->client.Disconnect();
    // Runtime owner must keep the DLL loaded for the SDK callback pump lifetime.
} catch (...) {}

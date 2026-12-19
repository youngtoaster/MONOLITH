#include "bridge.cpp"
#ifdef NDEBUG
#undef NDEBUG
#endif
#include <array>
#include <cassert>
#include <cstdio>

int main() {
    // No Prepare or Begin: no SDK Client construction, authorization or connect.
#if defined(_WIN32)
    const auto launch = current_launch_command();
    assert(launch && launch->starts_with('\"') && launch->ends_with("\" --discord-studio-join"));
#endif
    auto generic = make_activity(6, {}, {});
    assert(generic.Details() == "MONOLITH Studio Session");
    assert(generic.State() == "6/6 collaborators");
    assert(!generic.Party());
    assert(!generic.Secrets());
    constexpr auto party = "mp1.abcdefghijklmnopqrstuvwxyzABCDEF";
    constexpr auto ticket = "dj1.abcdefghijklmnopqrstuvwxyzABCDEF";
    auto active = make_activity(2, party, ticket);
    assert(active.Party()->Id() == party);
    assert(active.Party()->CurrentSize() == 2 && active.Party()->MaxSize() == 6);
    assert(active.Secrets()->Join() == ticket);
    assert(active.Party()->Privacy() == discordpp::ActivityPartyPrivacy::Private);
    assert(active.SupportedPlatforms() == discordpp::ActivityGamePlatforms::Desktop);
    assert(MonolithDiscordTickV1()==0);
    assert(MonolithDiscordActivityStatusV1()==0);
    std::array<char,37> buffer{};
    assert(!MonolithDiscordPublishV1(nullptr,0,nullptr,0,6,0));
    assert(!MonolithDiscordPublishV1(party,36,ticket,36,2,60));
    assert(MonolithDiscordTakeV1(buffer.data(),buffer.size())==0);
    MonolithDiscordClearV1();
    MonolithDiscordEndV1();
    std::printf("PASS official SDK %d.%d.%d: disabled state; generic has no party or secrets; join activity carries only validated scope\n",
        discordpp::Client::GetVersionMajor(), discordpp::Client::GetVersionMinor(), discordpp::Client::GetVersionPatch());
}

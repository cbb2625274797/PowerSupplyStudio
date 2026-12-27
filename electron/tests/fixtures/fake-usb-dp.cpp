// ABI 1 (rust/host/src/sdk.rs). No SDK imports or forwarding.
#include <windows.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
using U = unsigned int;
using H = unsigned long long;
struct Ble { U size; int rssi; char key[128], name[256]; };
struct Info { U size, kind, hw, fw, count, flag, year, month, day, boot, app; char serial[128]; };
struct Meter {
    U size, max, mv, ma, v, i, seconds, mah, mwh;
    int temp;
    U group, mode, fault, channel;
    long long stamp;
};
struct Packet { U size, kind; Meter meter; U v, i, interval; };
struct System { U size, power, heat, reverse, light, screen, volume, autoOutput; int temp; U lock, signal; };
struct Preset { U size, index, v, i, ovp, ocp, enabled; };
static_assert(sizeof(System)==44 && sizeof(Preset)==28);
static_assert(sizeof(Ble)==392 && sizeof(Info)==172 && sizeof(Meter)==64 && sizeof(Packet)==88);
#define API extern "C" __declspec(dllexport)
#define DP(name) API int __cdecl atk_dp_##name

static void trace(const char* event) {
    FILE* f = nullptr;
    if (fopen_s(&f, "usb-events.txt", "a") || fprintf(f, "%s\n", event) < 0 || fclose(f)) abort();
}
static int unexpected() { trace("unexpected"); return -1; }
static int text(const char* value, unsigned char* out, U cap, U* required) {
    if (!required || !out || cap <= strlen(value)) return unexpected();
    *required = static_cast<U>(strlen(value) + 1);
    memcpy(out, value, *required);
    return 0;
}
static constexpr char key[] = "fixture-usb-only";
static bool opened, monitoring, cleared;
static U active;
static Preset edited{28, 2, 5000, 1000, 12000, 2000, 0};
static System settings{44, 2000, 70, 0, 8, 0, 0, 0, 250, 0, 0};
static char name[20] = "Bench";
static bool valid(H h) { return opened && h == 99; }

API U __cdecl atk_dp_abi_version() { trace("pss-fake-usb-abi1-m5"); return 1; }
DP(discover)(U index, unsigned char* out, U cap, U* required, U* count, U) {
    trace("discover");
    if (index || opened) return unexpected();
    *count = 1;
    return text(key, out, cap, required);
}
DP(ble_scan)(const char*, U, H* scan, U* count) {
    trace("scan"); *scan = 77; *count = 0; return 0;
}
DP(ble_scan_close)(H scan) { trace("scan-close"); return scan == 77 ? 0 : unexpected(); }
DP(ble_scan_get)(H, U, Ble*) { return unexpected(); }
DP(ble_open)(const char*, H*, U) { return unexpected(); }
DP(last_error)(unsigned char*, U, U*) { return unexpected(); }
DP(sdk_version)(unsigned char*, U, U*) { return unexpected(); }
DP(open)(const char* path, H* h, U) {
    trace("open");
    if (opened || strcmp(path, key)) return unexpected();
    opened = true; *h = 99; return 0;
}
DP(get_info)(H h, Info* info, U) {
    trace("info");
    if (!valid(h) || info->size != sizeof(Info)) return unexpected();
    *info = {172, 0, 1, 2, 0, 0, 0, 0, 0, 0, 0, "FAKEUSB"}; return 0;
}
static Meter reading() {
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    const auto stamp = static_cast<long long>((static_cast<H>(ft.dwHighDateTime) << 32) | ft.dwLowDateTime) / 10000 - 11644473600000LL;
    return {64, 30000, active ? edited.v : 5000u, 1000, 0, 0, cleared ? 0u : 60u,
            cleared ? 0u : 10u, cleared ? 0u : 50u, 250, active, 0, 0, 0, stamp};
}
DP(get_realtime)(H h, Meter* m, U) {
    trace(cleared ? "meter-zero" : "meter");
    if (!valid(h) || m->size != sizeof(Meter)) return unexpected();
    *m = reading(); return 0;
}
DP(monitor_start)(H h, U, U wave, U, U capacity) {
    trace("start");
    if (!valid(h) || monitoring || wave != 1 || capacity != 4096) return unexpected();
    monitoring = true; return 0;
}
DP(monitor_read)(H h, Packet* p, U cap, U* count, U* dropped) {
    trace("poll");
    if (!valid(h) || !monitoring || cap < 2) return unexpected();
    *count = 2; *dropped = 0;
    p[0] = {88, 1, reading(), 0, 0, 0};
    p[1] = {88, 2, {}, 0, 0, 10}; return 0;
}
DP(monitor_stop)(H h) {
    trace("stop");
    if (!valid(h) || !monitoring) return unexpected();
    monitoring = false; return 0;
}
DP(close)(H h) {
    trace("close");
    if (!valid(h) || monitoring) return unexpected();
    opened = false; return 0;
}
DP(get_system)(H h, System* s, U) {
    trace("settings");
    if (!valid(h) || s->size != sizeof(System)) return unexpected();
    *s = settings; return 0;
}
DP(set_system)(H h, System* s, U) {
    trace("set-settings");
    auto expected = settings;
    expected.volume = 2;
    if (!valid(h) || memcmp(&expected, s, sizeof(System))) return unexpected();
    settings = *s; return 0;
}
DP(get_preset)(H h, U index, Preset* p, U) {
    if (!valid(h) || index >= 10 || p->size != sizeof(Preset) || p->index != index) return unexpected();
    char event[16];
    sprintf_s(event, "preset:%u", index); trace(event);
    *p = index == 2 ? edited : Preset{28, index, 5000, 1000, 12000, 2000, 0};
    p->enabled = index == active; return 0;
}
DP(set_preset)(H h, Preset* p, U select, U output, U) {
    trace("set-preset");
    const Preset expected{28, 2, 6250, 1000, 12000, 2000, 0};
    if (!valid(h) || active || select || output || memcmp(&expected, p, sizeof(Preset))) return unexpected();
    edited = *p; return 0;
}
DP(select_preset)(H h, U index, U) {
    trace("select");
    if (!valid(h) || index != 2 || edited.v != 6250) return unexpected();
    active = index; return 0;
}
DP(set_output)(H h, U on, U mv, U ma, U clear, U) {
    trace("clear");
    if (!valid(h) || on || active != 2 || mv != 6250 || ma != 1000 || clear != 1) return unexpected();
    cleared = true; return 0;
}
DP(get_bluetooth_name)(H h, unsigned char* out, U cap, U* required, U) {
    trace(name);
    return valid(h) ? text(name, out, cap, required) : unexpected();
}
DP(set_bluetooth_name)(H h, const char* value, U) {
    if (!valid(h)) return unexpected();
    if (!strcmp(value, "Reject")) { trace("reject"); return -1; }
    if (!strcmp(value, "Mismatch")) { trace("ack-only"); return 0; }
    if (strcmp(value, "BenchUSB")) return unexpected();
    trace("rename"); strcpy_s(name, value); return 0;
}

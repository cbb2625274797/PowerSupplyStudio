// ABI 1 (rust/host/src/sdk.rs). No SDK imports or forwarding.
#include <windows.h>
#include <cstdio>
#include <share.h>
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
    // The Electron observer reads progress concurrently with SDK calls.
    FILE* f = _fsopen("events.txt", "a", _SH_DENYNO);
    if (f) { fprintf(f, "%s\n", event); fclose(f); }
}
// Marker files in the disposable working directory. Loss also defeats realtime probes.
static bool active(const char* file) { return GetFileAttributesA(file) != INVALID_FILE_ATTRIBUTES; }
static thread_local const char* detail = "";
static int fail(int code, const char* message) {
    detail = message;
    return code;
}
static int copyText(const char* text, unsigned char* out, U cap, U* required) {
    if (!required) return -1;
    *required = static_cast<U>(strlen(text) + 1);
    if (!out || cap < *required) return -6;
    memcpy(out, text, *required);
    return 0;
}
DP(last_error)(unsigned char* out, U cap, U* required) {
    return copyText(detail, out, cap, required);
}
DP(sdk_version)(unsigned char* out, U cap, U* required) {
    return copyText("1.0.0-fixture", out, cap, required);
}
DP(get_system)(H h, System* s, U) {
    trace("settings");
    if (h != 99 || active("down")) return -4;
    if (!s || s->size != sizeof(System)) return -1;
    *s = {44, 2000, 70, 0, 8, 0, 0, 0, 250, 0, 0};
    return 0;
}
DP(get_preset)(H h, U index, Preset* p, U) {
    trace("preset");
    if (h != 99 || active("down")) return -4;
    if (!p || index >= 10 || p->size != sizeof(Preset)) return -1;
    const bool slow = active("slow-presets");
    if (slow) {
        char event[16];
        sprintf_s(event, "group:%u", index);
        trace(event);
        Sleep(350);
    }
    *p = {28, index, 5000, 1000, 12000, 2000, index == 0 ? 1u : 0u};
    if (slow && index == 9) trace("presets-done");
    return 0;
}
#ifdef PSS_SEQUENCE_FIXTURE
// Simulate a BLE bench *already* supplying 24 V, current limit 2 A. Only a
// dedicated test build can accept the two predetermined voltage targets.
static U setMv = 24000, edits, readsAfter;
static bool fault;
static ULONGLONG dispatched;
DP(set_output)(H h, U on, U mv, U ma, U clear, U) {
    if (h != 99 || !on || ma != 2000 || clear || mv != (edits % 2 ? 24000u : 23000u)) {
        trace("unexpected:set_output"); return -1;
    }
    trace(mv == 24000 ? "set:24" : "set:23");
    ++edits; readsAfter = 0; dispatched = GetTickCount64(); setMv = mv;
    if (edits == 5 && active("ack-timeout")) { trace("ack:-3"); return -3; }
    return 0;
}
#endif
static Meter reading() {
    static U seq = 0;
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    const auto stamp = static_cast<long long>((static_cast<H>(ft.dwHighDateTime) << 32) | ft.dwLowDateTime) / 10000 - 11644473600000LL;
#ifdef PSS_SEQUENCE_FIXTURE
    return {64, 30000, setMv, 2000, setMv - 4, 132, ++seq, 0, 0, 309, 0, 1, fault ? 3u : 0u, 0, stamp};
#else
    return {64, 30000, 5000, 1000, 0, 0, ++seq, 0, 0, 250, 0, 0, 0, 0, stamp};
#endif
}
API U __cdecl atk_dp_abi_version() {
#ifdef PSS_SEQUENCE_FIXTURE
    trace("sequence-fixture-abi1");
#endif
    trace("fake-abi-1"); return 1;
}
DP(discover)(U, unsigned char*, U, U* required, U* count, U) {
    *required = *count = 0; return -2;
}
DP(ble_scan)(const char*, U, H* scan, U* count) {
    trace("scan");
    if (active("slow-scan")) Sleep(2600);
    if (active("late-scan")) Sleep(6800);
    if (active("drain-scan")) Sleep(17000);
    if (active("click-scan")) Sleep(4600);
    *scan = 77; *count = 1; return 0;
}
DP(ble_scan_get)(H scan, U index, Ble* b) {
    if (scan != 77 || index || b->size != sizeof(Ble)) return -1;
    *b = {392, -42, "fixture-only", "DP200"};
    if (active("manual")) strcpy_s(b->name, "DP200 Offline"); // visible but not auto-selected
    return 0;
}
DP(ble_scan_close)(H scan) { trace("scan-close"); return scan == 77 ? 0 : -1; }
DP(ble_open)(const char* key, H* handle, U) {
    if (strcmp(key, "fixture-only") || active("down")) return -1;
    trace("open");
    if (active("timeout-open")) Sleep(19000);
    else if (active("long-open")) Sleep(2600);
    else if (active("short-open")) Sleep(650);
    *handle = 99;
    return 0;
}
DP(get_info)(H h, Info* info, U) {
    // Returning to the device page must not repeat this initial exchange.
    static bool seen = false;
    if (seen) trace("unexpected:get_info");
    seen = true;
    if (h != 99 || info->size != sizeof(Info) || active("down") || active("info-failed")) return -4;
    *info = {172, 0, 1, 2, 0, 0, 0, 0, 0, 0, 0, "TESTFAKE"}; return 0;
}
static bool stalled = false, restarted = false, startPending = false;
static U monitorMs, monitorHz;
DP(get_realtime)(H h, Meter* m, U timeout) {
    if (h != 99 || m->size != sizeof(Meter) || active("down")) {
        trace("probe-down"); return fail(-4, "BLE disconnected");
    }
    if (active("timeout") || (!active("recover") && (active("silent") || active("wave-stale")))) {
        trace("probe-timeout");
        Sleep(timeout < 2000 ? timeout : 2000);
        return fail(-3, "get_realtime timeout"); // ATK_DP_TIMEOUT is not a disconnect.
    }
    *m = reading();
#ifdef PSS_SEQUENCE_FIXTURE
    if ((edits == 5 && !active("restore-stale")) ||
        (edits == 10 && active("restore-stale"))) {
        ++readsAfter;
        if (readsAfter == 1 && active("read-busy")) { trace("read:-7"); return -7; }
        if (active("read-stuck") || active("restore-stale") ||
            (active("read-old") && (readsAfter == 1 || GetTickCount64() - dispatched < 150))) {
            trace("read:prior"); m->mv = setMv == 24000 ? 23000 : 24000;
        } else if (active("read-conflict")) {
            trace("read:conflict"); m->mv = 22000;
        } else if (active("read-protection")) {
            trace("read:protection"); fault = true; m->fault = 3;
        } else trace("read:current");
    }
#endif
    if (active("wave-only") || stalled) {
        trace("probe-ok");
        m->seconds += 1000000; // Distinguish a successful probe from a cached meter.
    }
    return 0;
}
DP(monitor_start)(H h, U ms, U wave, U hz, U capacity) {
    if (h != 99 || active("down")) return -4;
    if (ms < 200 || wave != 1 || (hz != 10 && hz != 50 && hz != 100) || capacity != 4096) {
        trace("unexpected:monitor-options"); return -1;
    }
    monitorMs = ms; monitorHz = hz;
    // Hold the second start so the upgrade test can model an old client
    // editing preferences while the new host reconfigures a live stream.
    if (active("hold-refresh")) {
        trace("refreshing");
        for (int i = 0; i < 500 && !active("continue-refresh"); ++i) Sleep(10);
        if (!active("continue-refresh")) return -3;
    }
    if (stalled && active("restart-busy") && !startPending) {
        startPending = true; trace("restart-busy"); return fail(-7, "monitor busy");
    }
    startPending = false;
    if (stalled) { stalled = false; restarted = true; }
    trace("start"); return 0;
}
DP(monitor_read)(H h, Packet* p, U cap, U* count, U* dropped) {
    *count = *dropped = 0;
    if (h != 99 || cap < 2) return -1;
    static bool injected = false;
    if (active("down")) { trace("down"); return fail(-4, "BLE disconnected"); }
    if (startPending) { trace("unexpected:drain-stopped-queue"); return -1; }
#ifdef PSS_SEQUENCE_FIXTURE
    static ULONGLONG due;
    const auto clock = GetTickCount64();
    if (monitorMs != 200 || monitorHz != 100 || cap < 21) { trace("unexpected:rate"); return -1; }
    if (clock < due) return 0;
    due = clock + monitorMs;
    p[(*count)++] = {88, 1, reading(), 0, 0, 0};
    for (int j = 0; j < 20; ++j) p[(*count)++] = {88, 2, {}, setMv - 4, 132, 10};
    return 0;
#endif
    if (active("intermittent")) {
        // Simulate BLE batches rather than one packet per desktop polling tick.
        static ULONGLONG next = 0;
        static unsigned step = 0;
        static const char* names[] = {"flap-3", "flap-7", "flap-8"};
        static const int codes[] = {-3, -7, -8};
        if (!injected) { trace("intermittent"); injected = true; }
        if (monitorMs != 200 || monitorHz != 100 || cap < 21) {
            trace("unexpected:ble-cadence"); return -1;
        }
        if (step < 3 && active(names[step])) {
            trace(names[step]); return fail(codes[step++], "temporary read error");
        }
        const auto now = GetTickCount64();
        if (now < next) return 0;
        next = now + monitorMs;
        p[(*count)++] = {88, 1, reading(), 0, 0, 0};
        for (int i = 0; i < 20; ++i) p[(*count)++] = {88, 2, {}, 0, 0, 10};
        return 0;
    }
    if (!injected && active("error")) {
        injected = true; trace("error"); return fail(-3, "monitor_read timeout");
    }
    if (active("timeout")) return 0;
    if (!restarted && (active("stall") || active("restart-busy"))) {
        if (!stalled) trace("stall");
        stalled = true;
        return 0;
    }
    const bool recover = active("recover");
    if (!recover && active("silent")) {
        if (!injected) { trace("silent"); injected = true; }
        return 0;
    }
    const bool waveStale = !recover && active("wave-stale");
    if (!waveStale && !active("wave-only")) {
        auto m = reading();
        if (recover || restarted) m.seconds += 2000000; // Only a new monitor meter carries this tag.
        if (!injected && active("invalid")) {
            injected = true; trace("invalid"); m.mode = 99;
        }
        p[(*count)++] = {88, 1, m, 0, 0, 0};
    } else if (!injected) {
        injected = true; trace(waveStale ? "wave-stale" : "wave-only");
    }
    U interval = 10;
    if (!injected && active("bad-wave")) {
        injected = true; trace("bad-wave"); interval = 0;
    }
    p[(*count)++] = {88, 2, {}, 0, 0, interval};
    return 0;
}
DP(monitor_stop)(H) { trace("stop"); return 0; }
DP(close)(H) { trace("close"); return 0; }

// Eagerly resolved but never allowed in this test.
#define REFUSE(name, ...) DP(name)(__VA_ARGS__) { trace("unexpected:" #name); return -100; }
REFUSE(open, const char*, H*, U)
#ifndef PSS_SEQUENCE_FIXTURE
REFUSE(set_output, H, U, U, U, U, U)
#endif
REFUSE(set_system, H, System*, U)
REFUSE(set_preset, H, Preset*, U, U, U)
REFUSE(select_preset, H, U, U)
REFUSE(get_bluetooth_name, H, unsigned char*, U, U*, U)
REFUSE(set_bluetooth_name, H, const char*, U)

#!/usr/bin/env python3
"""Power Supply Studio loopback API helper; Python standard library only."""
from __future__ import annotations

import argparse
import contextlib
from datetime import datetime, timedelta, timezone
import getpass
import http.client
import json
import math
import os
from pathlib import Path
import re
import socket
import struct
import sys
import threading
import time
import uuid
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlencode, urlsplit

EXIT_USAGE = 2
EXIT_HTTP = 3
EXIT_TRANSPORT = 4
EXIT_CONFIRMATION = 5
MAX_BODY = 64 * 1024
MAX_RESPONSE = 4 * 1024 * 1024
TIMEOUT = 20
TOKEN_RE = re.compile(r"^[0-9a-fA-F]{64}$")

DP_SETTINGS = {"overpowerDeciwatts": (100, 2150), "overheatCelsius": (50, 80),
               "reverseProtectionEnabled": None, "autoOutputEnabled": None, "panelLocked": None,
                "backlightLevel": (2, 20),
               "screenOffLevel": (0, 6), "volumeLevel": (0, 3)}
DP_PRESET = {"setMillivolts": (0, 30000), "setMilliamps": (0, 10000),
             "ovpMillivolts": (0, 30000), "ocpMilliamps": (0, 10000)}
DP_WRITES = {"dp200-settings-update": DP_SETTINGS, "dp200-preset-update": DP_PRESET}
DP_READS = {"dp200-settings", "dp200-presets", "dp200-details", "dp200-bluetooth-name"}
DP_FEATURE_WRITES = {"dp200-preset-select", "dp200-statistics-clear", "dp200-bluetooth-name-update"}
DP_DEVICE_WRITES = set(DP_WRITES) | DP_FEATURE_WRITES


def _valid_dp200_name(value: object) -> bool:
    return (isinstance(value, str) and 1 <= len(value) <= 19 and value.strip() == value
            and all(" " <= character <= "~" for character in value))

CAPTURE_SIGNALS = {
    "Voltage": 30, "Current": 10, "Power": 300, "CurrentSlewRate": 10_000,
    "Temperature": 200, "Protection": 6, "OperatingMode": 3, "Output": 1,
    "ConnectionLoss": 1, "SampleGap": 60_000,
}
CAPTURE_COMPARISONS = {
    "GreaterThan", "GreaterThanOrEqual", "LessThan", "LessThanOrEqual", "Equal",
    "NotEqual", "InsideRange", "OutsideRange", "RisingEdge", "FallingEdge", "Changed",
}
CAPTURE_CONDITION_FIELDS = {
    "signal", "comparison", "threshold", "upperThreshold", "durationMilliseconds", "enabled",
}
CAPTURE_RULE_FIELDS = {
    "matchMode", "conditions", "preTriggerSeconds", "postTriggerSeconds", "singleShot", "autoSave",
}

READ_ACTIONS = {
    "dp200-settings": ("GET", "/api/v1/dp200/settings"),
    "dp200-presets": ("GET", "/api/v1/dp200/presets"),
    "dp200-details": ("GET", "/api/v1/dp200/details"),
    "dp200-bluetooth-name": ("GET", "/api/v1/dp200/bluetooth-name"),
    "openapi": ("GET", "/openapi.json"),
    "state": ("GET", "/api/v1/state"),
    "latest": ("GET", "/api/v1/telemetry/latest"),
    "samples": ("GET", "/api/v1/telemetry/samples"),
    "settings": ("GET", "/api/v1/settings"),
    "automation": ("GET", "/api/v1/automation"),
    "automation-programs": ("GET", "/api/v1/automation/programs"),
    "replay-files": ("GET", "/api/v1/replay/files"),
    "devices": ("GET", "/api/v1/ble/devices"),
    "logs": ("GET", "/api/v1/logs"),
    "trigger-config": ("GET", "/api/v1/trigger/config"),
    "trigger-status": ("GET", "/api/v1/trigger/status"),
    "trigger-captures": ("GET", "/api/v1/trigger/captures"),
    "trigger-samples": ("GET", "/api/v1/trigger/samples"),
}
WRITE_ACTIONS = {
    "trigger-config-update": ("PUT", "/api/v1/trigger/config"),
    "trigger-arm": ("POST", "/api/v1/trigger/arm"),
    "trigger-disarm": ("POST", "/api/v1/trigger/disarm"),
    "trigger-save": ("POST", "/api/v1/trigger/save"),
    "automation-sequence-update": ("PUT", "/api/v1/automation/programs/sequence"),
    "automation-sweep-update": ("PUT", "/api/v1/automation/programs/sweep"),
    "automation-timer-update": ("PUT", "/api/v1/automation/programs/timer"),
    "automation-run": ("POST", "/api/v1/automation/run"),
    "automation-stop": ("POST", "/api/v1/automation/stop"),
    "replay-start": ("POST", "/api/v1/replay/start"),
    "replay-stop": ("POST", "/api/v1/replay/stop"),
    "ble-connect": ("POST", "/api/v1/ble/connect"),
    "ble-disconnect": ("POST", "/api/v1/ble/disconnect"),
    "emergency-stop": ("POST", "/api/v1/control/emergency-stop"),
    "dp200-settings-update": ("PUT", "/api/v1/dp200/settings"),
    "dp200-preset-update": ("PUT", "/api/v1/dp200/presets"),
    "dp200-preset-select": ("POST", "/api/v1/dp200/presets/{index}/select"),
    "dp200-statistics-clear": ("POST", "/api/v1/dp200/statistics/clear"),
    "dp200-bluetooth-name-update": ("PUT", "/api/v1/dp200/bluetooth-name"),
    "simulate-start": ("POST", "/api/v1/simulation/start"),
    "output": ("PUT", "/api/v1/control/output"),
    "setpoints": ("PUT", "/api/v1/control/setpoints"),
    "limits": ("PUT", "/api/v1/control/limits"),
    "fault-clear": ("POST", "/api/v1/control/fault/clear"),
    "scan-start": ("POST", "/api/v1/ble/scan/start"),
    "scan-stop": ("POST", "/api/v1/ble/scan/stop"),
    "record-start": ("POST", "/api/v1/recording/start"),
    "record-stop": ("POST", "/api/v1/recording/stop"),
    "refresh": ("PUT", "/api/v1/settings/refresh"),
    "preset-update": ("PUT", "/api/v1/settings/presets/{index}"),
    "preset-apply": ("POST", "/api/v1/settings/presets/{index}/apply"),
    "settings-save": ("POST", "/api/v1/settings/save"),
}


def _die(message: str, code: int = EXIT_USAGE) -> "NoReturn":
    print(f"error: {message}", file=sys.stderr)
    raise SystemExit(code)


def _json_number(value: str) -> float:
    try:
        number = float(value)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a number") from None
    if not math.isfinite(number):
        raise argparse.ArgumentTypeError("must be finite")
    return number


def _nonnegative_int(value: str) -> int:
    try:
        result = int(value, 10)
    except ValueError:
        raise argparse.ArgumentTypeError("must be an integer") from None
    if result < 0:
        raise argparse.ArgumentTypeError("must be nonnegative")
    return result


def _bounded_int(minimum: int, maximum: int):
    def parse(value: str) -> int:
        try:
            result = int(value, 10)
        except ValueError:
            raise argparse.ArgumentTypeError("must be an integer") from None
        if not minimum <= result <= maximum:
            raise argparse.ArgumentTypeError(f"must be between {minimum} and {maximum}")
        return result
    return parse


class _Once(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        if getattr(namespace, self.dest, None) is not None:
            parser.error(f"duplicate option {option_string}")
        setattr(namespace, self.dest, values)


def _identifier(text: str) -> str:
    if not re.fullmatch(r"[a-fA-F0-9]{32}", text):
        raise argparse.ArgumentTypeError("use the current 32-hex-character identifier")
    return text


def _guid(text: str) -> str:
    try:
        return str(uuid.UUID(text))
    except (ValueError, AttributeError):
        raise argparse.ArgumentTypeError("must be a GUID") from None


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON property")
        result[key] = value
    return result


def _strict_json_constant(value: str):
    raise ValueError("non-finite JSON number")


def _is_finite_json_number(value: object) -> bool:
    return (type(value) is int) or (type(value) is float and math.isfinite(value))


def _program_object(text: str, kind: str) -> dict:
    try:
        value = json.loads(text, object_pairs_hook=_unique_object, parse_constant=_strict_json_constant)
    except (ValueError, TypeError, json.JSONDecodeError):
        _die(f"{kind} program must be valid JSON with no duplicate properties or non-finite numbers")
    if not isinstance(value, dict):
        _die(f"{kind} program JSON root must be an object")
    return value


def _exact_fields(value: object, fields: set[str]) -> bool:
    return isinstance(value, dict) and value.keys() == fields


def _valid_label(name: object) -> bool:
    return isinstance(name, str) and bool(name.strip()) and len(name.encode("utf-16-le", errors="surrogatepass")) <= 128


def _validate_sequence_program(value: object) -> dict:
    root_fields = {"loop", "loopCount", "outputOffAtEnd", "groups"}
    group_fields = {"name", "repeatCount", "steps"}
    step_fields = {"name", "voltage", "current", "output", "dwellSeconds"}
    def invalid() -> None:
        _die("sequence JSON must match the API program fields and supported limits")
    if not _exact_fields(value, root_fields):
        invalid()
    if (type(value["loop"]) is not bool or type(value["outputOffAtEnd"]) is not bool
            or type(value["loopCount"]) is not int or not 1 <= value["loopCount"] <= 10_000
            or not isinstance(value["groups"], list) or len(value["groups"]) > 1_000):
        invalid()
    authored_steps = 0
    steps_per_pass = 0
    for group in value["groups"]:
        if (not _exact_fields(group, group_fields) or not _valid_label(group["name"])
                or type(group["repeatCount"]) is not int
                or not 1 <= group["repeatCount"] <= 10_000 or not isinstance(group["steps"], list)):
            invalid()
        authored_steps += len(group["steps"])
        if authored_steps > 10_000:
            invalid()
        steps_per_pass += len(group["steps"]) * group["repeatCount"]
        for step in group["steps"]:
            if not _exact_fields(step, step_fields) or not _valid_label(step["name"]):
                invalid()
            for key, maximum in (("voltage", 30), ("current", 10)):
                number = step[key]
                if number is not None and (not _is_finite_json_number(number) or not 0 <= number <= maximum):
                    invalid()
            if step["output"] is not None and type(step["output"]) is not bool:
                invalid()
            if (not _is_finite_json_number(step["dwellSeconds"])
                    or not 0 <= step["dwellSeconds"] <= 86_400):
                invalid()
    expanded = steps_per_pass * (value["loopCount"] if value["loop"] else 1)
    if expanded > 1_000_000:
        invalid()
    return value


def _validate_sweep_program(value: object) -> dict:
    fields = {"target", "start", "stop", "step", "dwellSeconds", "outputOffAtEnd"}
    def invalid() -> None:
        _die("sweep JSON must match the API program fields, direction, and supported limits")
    if (not _exact_fields(value, fields) or not isinstance(value["target"], str)
            or value["target"] not in {"Voltage", "Current"}):
        invalid()
    if type(value["outputOffAtEnd"]) is not bool:
        invalid()
    maximum = 30 if value["target"] == "Voltage" else 10
    if (any(not _is_finite_json_number(value[name]) for name in ("start", "stop", "step", "dwellSeconds"))
            or not 0 <= value["start"] <= maximum or not 0 <= value["stop"] <= maximum
            or not 0 <= value["dwellSeconds"] <= 86_400):
        invalid()
    difference = value["stop"] - value["start"]
    if abs(difference) >= 1e-12:
        step = value["step"]
        if step == 0 or (step > 0) != (difference > 0):
            invalid()
        if abs(step) <= abs(difference):
            ratio = abs(difference / step)
            if not math.isfinite(ratio):
                invalid()
            intervals = math.floor(ratio + 1e-10)
            if intervals > 19_999:
                invalid()
    return value


def _validate_timer_program(value: object) -> dict:
    fields = {"totalSeconds", "outputOffAtEnd"}
    if (not _exact_fields(value, fields) or type(value["outputOffAtEnd"]) is not bool
            or not _is_finite_json_number(value["totalSeconds"])
            or not 0 < value["totalSeconds"] <= 604_800):
        _die("timer JSON must match the API program fields with duration in (0, 604800] seconds")
    return value


def _ble_address(text: str) -> str:
    if not isinstance(text, str) or not re.fullmatch(r"[0-9A-F]{12}", text):
        _die("address must be the canonical 12-character uppercase BLE address shown by devices")
    return text


def _ble_device_is_fresh(value: object, *, now: datetime | None = None) -> bool:
    if (not isinstance(value, dict) or not isinstance(value.get("address"), str)
            or not re.fullmatch(r"[0-9A-F]{12}", value["address"])
            or not isinstance(value.get("name"), str) or not isinstance(value.get("lastSeenUtc"), str)):
        return False
    try:
        seen = datetime.fromisoformat(value["lastSeenUtc"].replace("Z", "+00:00"))
        if seen.tzinfo is None:
            return False
        age = ((now or datetime.now(timezone.utc)) - seen.astimezone(timezone.utc)).total_seconds()
    except (TypeError, ValueError, OverflowError):
        return False
    return 0 <= age <= 15


def _replay_file_name(text: str) -> str:
    if not isinstance(text, str) or not re.fullmatch(r"(?i)[A-Za-z0-9._-]{1,124}\.csv", text):
        _die("file-name must be a listed CSV basename; directory paths are not accepted")
    return text


def _check_automation_programs(value: object) -> None:
    if not _exact_fields(value, {"sequence", "sweep", "timer"}):
        _die("automation programs response does not match the current contract", EXIT_CONFIRMATION)
    try:
        _validate_sequence_program(value["sequence"])
        _validate_sweep_program(value["sweep"])
        _validate_timer_program(value["timer"])
    except SystemExit:
        _die("automation programs response contains invalid or unsupported values", EXIT_CONFIRMATION)


def _check_automation_program_update(value: object, action: str, requested: dict) -> None:
    _check_automation_programs(value)
    kind = action.removeprefix("automation-").removesuffix("-update")
    if value[kind] != requested:
        _die(f"saved {kind} program does not match the request; inspect current programs and do not retry",
             EXIT_CONFIRMATION)


def _check_replay_files(value: object) -> None:
    if not isinstance(value, list) or len(value) > 200:
        _die("replay files response must be an array of at most 200 entries", EXIT_CONFIRMATION)
    names = set()
    for item in value:
        if (not _exact_fields(item, {"fileName", "sizeBytes", "lastWriteUtc"})
                or not isinstance(item["fileName"], str) or type(item["sizeBytes"]) is not int
                or item["sizeBytes"] < 0 or not isinstance(item["lastWriteUtc"], str)):
            _die("replay files response contains an invalid entry", EXIT_CONFIRMATION)
        try:
            _replay_file_name(item["fileName"])
        except SystemExit:
            _die("replay files response contains an unsafe file name", EXIT_CONFIRMATION)
        if item["fileName"] in names:
            _die("replay files response contains duplicate names", EXIT_CONFIRMATION)
        names.add(item["fileName"])


def _check_operation_response(value: object, *, expected_session: str | None = None,
                              expected_state_session: str | None = None,
                              expected_connected: bool | None = None, expected_replay: bool | None = None,
                              expected_automation: bool | None = None, output_off: bool = False) -> None:
    if (not _exact_fields(value, {"operationId", "sessionId", "outcome", "state"})
            or value.get("outcome") != "confirmed" or not isinstance(value.get("sessionId"), str)
            or not isinstance(value.get("state"), dict)):
        _die("write was not confirmed by an ApiOperationResponse; inspect state and do not retry",
             EXIT_CONFIRMATION)
    try:
        uuid.UUID(value["operationId"])
    except (ValueError, TypeError, AttributeError):
        _die("write response has no valid operationId; inspect state and do not retry", EXIT_CONFIRMATION)
    state = value["state"]
    if expected_session is not None and value["sessionId"] != expected_session:
        _die("write confirmation belongs to another session; inspect state and do not retry", EXIT_CONFIRMATION)
    if expected_state_session is not None and state.get("sessionId") != expected_state_session:
        _die("confirmed state belongs to another session; inspect state and do not retry", EXIT_CONFIRMATION)
    if expected_connected is not None and state.get("isConnected") is not expected_connected:
        _die("confirmed session state does not match the request; inspect state and do not retry", EXIT_CONFIRMATION)
    if expected_replay is not None and state.get("isReplaying") is not expected_replay:
        _die("confirmed replay state does not match the request; inspect state and do not retry", EXIT_CONFIRMATION)
    if expected_automation is not None and state.get("isAutomationRunning") is not expected_automation:
        _die("confirmed automation state does not match the request; inspect state and do not retry", EXIT_CONFIRMATION)
    if output_off and (state.get("sessionId") != expected_session or _live_output(state) is not False):
        _die("emergency-stop did not confirm output off in the expected session; do not retry", EXIT_CONFIRMATION)


def _validate_capture_rules(value: object) -> dict:
    def invalid() -> None:
        _die("rules JSON must match the complete CaptureRuleSet with valid fields and enums")

    if not isinstance(value, dict) or value.keys() != CAPTURE_RULE_FIELDS:
        invalid()
    if (not isinstance(value.get("matchMode"), str) or value["matchMode"] not in {"All", "Any"}):
        invalid()
    conditions = value["conditions"]
    if not isinstance(conditions, list) or not 1 <= len(conditions) <= 8:
        invalid()
    if (not _is_finite_json_number(value["preTriggerSeconds"])
            or not 0 <= value["preTriggerSeconds"] <= 300
            or not _is_finite_json_number(value["postTriggerSeconds"])
            or not 0 <= value["postTriggerSeconds"] <= 120
            or type(value["singleShot"]) is not bool or type(value["autoSave"]) is not bool):
        invalid()

    enabled_count = 0
    for condition in conditions:
        if not isinstance(condition, dict) or condition.keys() != CAPTURE_CONDITION_FIELDS:
            invalid()
        signal = condition["signal"]
        comparison = condition["comparison"]
        threshold = condition["threshold"]
        upper = condition["upperThreshold"]
        duration = condition["durationMilliseconds"]
        enabled = condition["enabled"]
        if (not isinstance(signal, str) or signal not in CAPTURE_SIGNALS
                or not isinstance(comparison, str) or comparison not in CAPTURE_COMPARISONS
                or not _is_finite_json_number(threshold) or not _is_finite_json_number(upper)
                or type(duration) is not int or not 0 <= duration <= 600_000
                or type(enabled) is not bool):
            invalid()
        maximum = CAPTURE_SIGNALS[signal]
        minimum = -maximum if signal == "CurrentSlewRate" else 0
        if not (minimum <= threshold <= maximum and minimum <= upper <= maximum):
            invalid()
        if comparison in {"InsideRange", "OutsideRange"} and upper <= threshold:
            invalid()
        if comparison in {"RisingEdge", "FallingEdge", "Changed"} and duration != 0:
            invalid()
        if signal == "ConnectionLoss" and duration != 0:
            invalid()
        if (signal in {"ConnectionLoss", "SampleGap"}
                and comparison in {"Equal", "NotEqual", "InsideRange", "OutsideRange"}):
            invalid()
        enabled_count += enabled
    if enabled_count == 0:
        invalid()
    return value


def _capture_rules_from_json(text: str) -> dict:
    try:
        value = json.loads(text, object_pairs_hook=_unique_object, parse_constant=_strict_json_constant)
    except (ValueError, TypeError):
        _die("--rules-json must be valid JSON without duplicate properties or non-finite numbers")
    return _validate_capture_rules(value)


def _check_trigger_status(value: object) -> None:
    required = {"isArmed", "isCapturing", "progress", "status", "activeCaptureId", "canArm", "saveError"}
    if not isinstance(value, dict) or value.keys() != required:
        _die("trigger status response does not match the current contract", EXIT_CONFIRMATION)
    if (type(value["isArmed"]) is not bool or type(value["isCapturing"]) is not bool
            or not _is_finite_json_number(value["progress"]) or not 0 <= value["progress"] <= 1
            or not isinstance(value["status"], str) or type(value["canArm"]) is not bool
            or (value["saveError"] is not None and not isinstance(value["saveError"], str))):
        _die("trigger status response contains invalid values", EXIT_CONFIRMATION)
    active_id = value["activeCaptureId"]
    if active_id is not None:
        try:
            uuid.UUID(active_id)
        except (ValueError, TypeError, AttributeError):
            _die("trigger status activeCaptureId is invalid", EXIT_CONFIRMATION)


def _check_trigger_capture(value: object) -> None:
    required = {"id", "sessionId", "sourceKind", "reason", "triggeredAt", "completedAt", "triggerIndex",
                "preTriggerComplete", "postTriggerComplete", "isComplete", "incompleteReason", "csvFileName",
                "sampleCount", "configuration"}
    if not isinstance(value, dict) or value.keys() != required:
        _die("trigger capture metadata does not match the current contract", EXIT_CONFIRMATION)
    try:
        uuid.UUID(value["id"])
    except (ValueError, TypeError, AttributeError):
        _die("trigger capture id is invalid", EXIT_CONFIRMATION)
    if (not isinstance(value["sessionId"], str)
            or not isinstance(value["sourceKind"], str) or value["sourceKind"] not in {"hardware", "simulation", "replay"}
            or not isinstance(value["reason"], str) or not isinstance(value["triggeredAt"], str)
            or (value["completedAt"] is not None and not isinstance(value["completedAt"], str))
            or type(value["triggerIndex"]) is not int or value["triggerIndex"] < 0
            or any(type(value[name]) is not bool for name in ("preTriggerComplete", "postTriggerComplete", "isComplete"))
            or (value["incompleteReason"] is not None and not isinstance(value["incompleteReason"], str))
            or (value["csvFileName"] is not None and not isinstance(value["csvFileName"], str))
            or type(value["sampleCount"]) is not int or not 0 <= value["sampleCount"] <= 500_000):
        _die("trigger capture metadata contains invalid values", EXIT_CONFIRMATION)
    _validate_capture_rules(value["configuration"])


def _check_trigger_sample(value: object) -> None:
    fields = {"timestamp", "voltage", "current", "power", "temperature", "energyWh", "capacityAh", "outputOn", "mode"}
    if (not isinstance(value, dict) or value.keys() - {"workSeconds"} != fields
            or ("workSeconds" in value and (type(value["workSeconds"]) is not int
                                             or not 0 <= value["workSeconds"] <= 0xffffffff))):
        _die("trigger telemetry sample does not match the current contract", EXIT_CONFIRMATION)
    numeric = ("voltage", "current", "power", "temperature", "energyWh", "capacityAh")
    if (not isinstance(value["timestamp"], str)
            or any(not _is_finite_json_number(value[name]) for name in numeric)
            or type(value["outputOn"]) is not bool or type(value["mode"]) is not int or value["mode"] not in {0, 1, 2, 3}):
        _die("trigger telemetry sample contains invalid values", EXIT_CONFIRMATION)


def _check_trigger_response(response: object, action: str, args: argparse.Namespace) -> None:
    if (not isinstance(response, dict) or response.keys() != {"operationId", "sessionId", "outcome", "state"}
            or response.get("outcome") != "confirmed"
            or not isinstance(response.get("state"), dict) or not isinstance(response.get("sessionId"), str)):
        _die("trigger write was not confirmed by an ApiOperationResponse; inspect state and do not retry",
             EXIT_CONFIRMATION)
    try:
        uuid.UUID(response.get("operationId", ""))
    except (ValueError, TypeError, AttributeError):
        _die("trigger write response has no valid operationId; inspect state and do not retry", EXIT_CONFIRMATION)
    if action in {"trigger-arm", "trigger-disarm"} and response["sessionId"] != args.session:
        _die("trigger write confirmation belongs to another session; inspect state and do not retry", EXIT_CONFIRMATION)


class _ArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> "NoReturn":
        # argparse includes invalid choices and unrecognized arguments in diagnostics.
        super().error(_redact_text(message))


def make_parser() -> argparse.ArgumentParser:
    parser = _ArgumentParser(
        allow_abbrev=False,
        description="Power Supply Studio loopback client; read-only unless --write is specified."
    )
    selector = parser.add_mutually_exclusive_group()
    selector.add_argument("--instance", help="select the running host by the ID in its Agent prompt")
    selector.add_argument("--base-url", help="select a verified instance by http://127.0.0.1:<port>")
    parser.add_argument("--write", action="store_true",
                        help="required for every state-changing request")
    parser.add_argument("--self-test", action="store_true",
                        help="run fully offline tests against a temporary mock server")
    sub = parser.add_subparsers(dest="action")
    sub.add_parser("inspect", help="check API compatibility and read current state without changing anything")

    for name in READ_ACTIONS:
        item = sub.add_parser(name)
        if name in DP_READS:
            item.allow_abbrev = False
            item.add_argument("--session", required=True, type=_identifier, action=_Once)
        elif name == "samples":
            item.add_argument("--cursor", type=_nonnegative_int, default=0)
            item.add_argument("--limit", type=_bounded_int(1, 2000), default=200)
            item.add_argument("--epoch")
        elif name == "logs":
            item.add_argument("--limit", type=_bounded_int(1, 200), default=100)
        elif name == "trigger-samples":
            item.add_argument("--capture-id", required=True, type=_guid, action=_Once)
            item.add_argument("--cursor", type=_nonnegative_int, default=0)
            item.add_argument("--limit", type=_bounded_int(1, 2000), default=200)

    for name in WRITE_ACTIONS:
        item = sub.add_parser(name)
        if name == "trigger-config-update":
            item.allow_abbrev = False
            item.add_argument("--rules-json", required=True, action=_Once)
        elif name in {"trigger-arm", "trigger-disarm"}:
            item.add_argument("--session", required=True, type=_identifier, action=_Once)
        elif name == "trigger-save":
            item.add_argument("--capture-id", required=True, type=_guid, action=_Once)
        elif name in {"automation-sequence-update", "automation-sweep-update", "automation-timer-update"}:
            item.allow_abbrev = False
            item.add_argument("--program-json", required=True, action=_Once,
                              help="complete API program object as JSON; reviewed before sending")
        elif name == "automation-run":
            item.allow_abbrev = False
            item.add_argument("--session", required=True, type=_identifier, action=_Once)
            item.add_argument("--program", choices=("sequence", "sweep", "timer"), required=True, action=_Once)
        elif name in {"automation-stop", "ble-disconnect", "emergency-stop"}:
            item.allow_abbrev = False
            item.add_argument("--session", required=True, type=_identifier, action=_Once)
        elif name == "replay-start":
            item.allow_abbrev = False
            item.add_argument("--file-name", required=True, action=_Once,
                              help="CSV basename returned by replay-files; paths are not accepted")
        elif name == "ble-connect":
            item.allow_abbrev = False
            selection = item.add_mutually_exclusive_group(required=True)
            selection.add_argument("--address", action=_Once,
                                   help="canonical 12-character uppercase address; masked in output")
            selection.add_argument("--device-name", action=_Once,
                                   help="exact name from devices; accepted only when unique in the fresh scan")
        elif name in {"dp200-preset-select", "dp200-bluetooth-name-update"}:
            item.allow_abbrev = False
            item.add_argument("--session", required=True, type=_identifier, action=_Once)
            item.add_argument("--revision", required=True, type=_identifier, action=_Once)
            if name == "dp200-preset-select":
                item.add_argument("--index", required=True, type=_bounded_int(0, 9), action=_Once)
            else:
                item.add_argument("--name", required=True, action=_Once)
        elif name == "dp200-statistics-clear":
            item.allow_abbrev = False
            item.add_argument("--session", required=True, type=_identifier, action=_Once)
        elif name in DP_WRITES:
            item.allow_abbrev = False
            item.add_argument("--session", required=True, type=_identifier, action=_Once)
            item.add_argument("--revision", required=True, type=_identifier, action=_Once)
            if name == "dp200-preset-update":
                item.add_argument("--index", required=True, type=_bounded_int(0, 9), action=_Once)
            for field, bounds in DP_WRITES[name].items():
                flag = "--" + re.sub(r"[A-Z]", lambda m: "-" + m[0].lower(), field)
                if bounds is None:
                    item.add_argument(flag, dest=field, choices=("true", "false"), action=_Once)
                else:
                    item.add_argument(flag, dest=field, type=_bounded_int(*bounds), action=_Once)
        elif name == "output":
            item.add_argument("--session", required=True)
            choices = item.add_mutually_exclusive_group(required=True)
            choices.add_argument("--on", dest="enabled", action="store_true")
            choices.add_argument("--off", dest="enabled", action="store_false")
        elif name == "setpoints":
            item.add_argument("--session", required=True)
            item.add_argument("--voltage", type=_json_number, required=True)
            item.add_argument("--current", type=_json_number, required=True)
        elif name == "limits":
            item.add_argument("--session", required=True)
            item.add_argument("--ovp", type=_json_number, required=True)
            item.add_argument("--ocp", type=_json_number, required=True)
            item.add_argument("--opp", type=_json_number, required=True)
        elif name in {"fault-clear", "record-start", "record-stop", "preset-apply"}:
            item.add_argument("--session", required=True)
        if name in {"preset-update", "preset-apply"}:
            item.add_argument("--index", type=_bounded_int(0, 9), required=True)
        if name == "preset-update":
            item.add_argument("--name", required=True)
            item.add_argument("--voltage", type=_json_number, required=True)
            item.add_argument("--current", type=_json_number, required=True)
            item.add_argument("--enabled", choices=("true", "false"), required=True)
        if name == "refresh":
            item.add_argument("--meter-index", type=_bounded_int(0, 2), required=True)
            item.add_argument("--wave-index", type=_bounded_int(0, 2), required=True)
    return parser


def _strict_base_url(text: str) -> tuple[str, int, str]:
    try:
        parts = urlsplit(text)
        if (parts.scheme != "http" or parts.hostname != "127.0.0.1"
                or parts.port is None or parts.username is not None or parts.password is not None
                or parts.query or parts.fragment or parts.path not in ("", "/")):
            raise ValueError
        port = parts.port
        if not 1 <= port <= 65535 or text not in (f"http://127.0.0.1:{port}", f"http://127.0.0.1:{port}/"):
            raise ValueError
    except (ValueError, UnicodeError):
        _die("base URL must be exactly http://127.0.0.1:<port>, without credentials or path")
    return "127.0.0.1", port, f"http://127.0.0.1:{port}"


_INSTANCE_ID = re.compile(r"[0-9a-f]{32}")
_RUNTIME_KEYS = {"schemaVersion", "product", "apiVersion", "appVersion", "instanceId", "pid", "startedFileTime", "port"}


def _record(path: Path) -> dict | None:
    if not _INSTANCE_ID.fullmatch(path.stem) or path.suffix != ".json":
        return None
    try:
        if path.is_symlink() or not path.is_file():
            return None
        with path.open("rb") as stream:
            data = stream.read(4097)
        if len(data) > 4096:
            return None
        r = json.loads(data.decode("utf-8"), object_pairs_hook=_unique_object, parse_constant=_strict_json_constant)
    except (OSError, ValueError, RecursionError):
        return None
    if (not isinstance(r, dict) or r.keys() != _RUNTIME_KEYS or type(r["schemaVersion"]) is not int
            or r["schemaVersion"] != 1 or r["product"] != "PowerSupplyStudio" or r["instanceId"] != path.stem
            or not isinstance(r["appVersion"], str) or not r["appVersion"] or r["apiVersion"] != API_VERSION
            or type(r["pid"]) is not int or not 0 < r["pid"] <= 0xffffffff
            or not isinstance(r["startedFileTime"], str) or not re.fullmatch(r"[1-9][0-9]{0,19}", r["startedFileTime"])
            or type(r["port"]) is not int or not 1 <= r["port"] <= 65535):
        return None
    return r


def _host_matches(record: dict) -> bool:
    # Use the image path from Windows, never a command/path supplied by the record.
    import ctypes as c
    from ctypes import wintypes as w
    kernel = c.WinDLL("kernel32")
    kernel.OpenProcess.restype = w.HANDLE
    handle = kernel.OpenProcess(0x1000, False, w.DWORD(record["pid"]))  # QUERY_LIMITED_INFORMATION
    if not handle:
        return False
    process = w.HANDLE(handle)
    try:
        created, exited, system, user = (c.c_ulonglong() for _ in range(4))
        if not kernel.GetProcessTimes(process, c.byref(created), c.byref(exited), c.byref(system), c.byref(user)):
            return False
        if str(created.value) != record["startedFileTime"]:
            return False
        size = w.DWORD(32768)
        name = c.create_unicode_buffer(size.value)
        if not kernel.QueryFullProcessImageNameW(process, 0, name, c.byref(size)):
            return False
        image = Path(name.value)
        if image.name.lower() != "powersupplystudio.exe":
            return False
        # A packaged client belongs only to the installation that shipped it.
        if getattr(sys, "frozen", False):
            return image.parent / "skills" / "dp200-studio" / "bin" / "dp200.exe" == Path(sys.executable)
        return image.parent / "skills" / "dp200-studio" / "scripts" / "dp200.py" == Path(__file__).absolute()
    finally:
        kernel.CloseHandle(process)


def _owns_port(record: dict, client_port: int | None = None) -> bool:
    # Windows MIB_TCPTABLE_OWNER_PID: check LISTEN at discovery, then the exact
    # server-side ESTABLISHED connection before sending any HTTP headers.
    import ctypes as c
    table = c.WinDLL("iphlpapi").GetExtendedTcpTable
    size = c.c_ulong(0)
    loopback = socket.inet_aton("127.0.0.1")
    row = struct.Struct("<I4sI4sII")
    for _ in range(4):
        if size.value > 32 * 1024 * 1024:
            return False
        buffer = c.create_string_buffer(size.value) if size.value else None
        result = table(buffer, c.byref(size), False, socket.AF_INET, 5, 0)  # TCP_TABLE_OWNER_PID_ALL
        if result == 122:  # ERROR_INSUFFICIENT_BUFFER: table can grow between calls
            continue
        if result or buffer is None or len(buffer) < 4:
            return False
        count, = struct.unpack_from("<I", buffer)
        if 4 + count * row.size > len(buffer):
            return False
        for i in range(count):
            state, local, port, peer, remote, pid = row.unpack_from(buffer, 4 + i * row.size)
            if pid != record["pid"] or local != loopback or port & 0xffff != socket.htons(record["port"]):
                continue
            if client_port is None:
                if state == 2:
                    return True
            elif state == 5 and peer == loopback and remote & 0xffff == socket.htons(client_port):
                return True
        return False
    return False


def _discover(instance: str | None, url: str | None) -> dict:
    if instance is not None and not _INSTANCE_ID.fullmatch(instance):
        _die("discovery: invalid instance ID")
    port = None if url is None else _strict_base_url(url)[1]
    if sys.platform != "win32":
        _die("discovery: a local Windows host is required")
    directory = Path(os.environ.get("PSS_OFFLINE_RUNTIME_DIR", "")) if "PSS_OFFLINE_RUNTIME_DIR" in os.environ else (
        Path(os.environ.get("LOCALAPPDATA", "")) / "PowerSupplyStudio" / "runtime")
    if not directory.is_absolute() or directory.drive.startswith("\\\\"):
        _die("discovery: local runtime directory unavailable")
    matches = []
    try:
        files = [directory / f"{instance}.json"] if instance else directory.glob("*.json")
        for path in files:
            item = _record(path)
            if item and (port is None or port == item["port"]) and _host_matches(item) and _owns_port(item):
                matches.append(item)
                if len(matches) > 1:
                    _die("discovery: multiple instances; use --instance from the intended window's Agent prompt")
    except OSError:
        _die("discovery: cannot verify running host")
    if not matches:
        _die("discovery: no verified instance; check the running app and copy a fresh Agent prompt")
    return matches[0]


def _token() -> str:
    value = os.environ.get("DP200_API_TOKEN", "")
    if not value:
        if not sys.stdin.isatty():
            _die("no hidden terminal input is available; use a trusted process launcher to set DP200_API_TOKEN")
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                value = getpass.getpass("Current Power Supply Studio Bearer token (input hidden): ")
        except (EOFError, OSError, getpass.GetPassWarning):
            _die("hidden token prompt unavailable; use a trusted process launcher to set DP200_API_TOKEN")
    if not TOKEN_RE.fullmatch(value):
        _die("token must contain the current 64-hex-character value from the System page")
    return value


def _payload(action: str, args: argparse.Namespace) -> tuple[str, dict | None, str]:
    method, template = WRITE_ACTIONS[action]
    query: dict[str, str] = {}
    body: dict | None
    if action == "trigger-config-update":
        body = _capture_rules_from_json(args.rules_json)
    elif action in {"automation-sequence-update", "automation-sweep-update", "automation-timer-update"}:
        kind = action.removeprefix("automation-").removesuffix("-update")
        raw = _program_object(args.program_json, kind)
        validator = {"sequence": _validate_sequence_program, "sweep": _validate_sweep_program,
                     "timer": _validate_timer_program}[kind]
        body = validator(raw)
    elif action == "automation-run":
        body = {"expectedSessionId": args.session, "program": args.program}
    elif action in {"automation-stop", "ble-disconnect", "emergency-stop"}:
        body = {"expectedSessionId": args.session}
    elif action == "replay-start":
        body = {"fileName": _replay_file_name(args.file_name)}
    elif action == "replay-stop":
        body = {}
    elif action == "ble-connect":
        address = getattr(args, "address", None)
        body = {"address": _ble_address(address) if address is not None else "[resolved from fresh device scan]"}
    elif action in {"trigger-arm", "trigger-disarm"}:
        body = {"expectedSessionId": args.session}
    elif action == "trigger-save":
        body = {"captureId": args.capture_id}
    elif action == "dp200-preset-select":
        body = {"expectedSessionId": args.session, "expectedRevision": args.revision}
    elif action == "dp200-statistics-clear":
        body = {"expectedSessionId": args.session}
    elif action == "dp200-bluetooth-name-update":
        if not _valid_dp200_name(args.name):
            _die("bluetooth name must be 1..19 printable ASCII characters without surrounding spaces")
        body = {"expectedSessionId": args.session, "expectedRevision": args.revision, "name": args.name}
    elif action in DP_WRITES:
        patch = {name: getattr(args, name) for name in DP_WRITES[action] if getattr(args, name) is not None}
        if not patch:
            _die("supply at least one explicit device setting")
        if patch.keys() & {"autoOutputEnabled", "panelLocked"} and len(patch) != 1:
            _die("power-on behavior and panel lock each require an independent, explicitly authorized action")
        for field in ("reverseProtectionEnabled", "autoOutputEnabled", "panelLocked"):
            if field in patch:
                patch[field] = patch[field] == "true"
        body = {"expectedSessionId": args.session, "expectedRevision": args.revision, "patch": patch}
        if action == "dp200-preset-update":
            body["index"] = args.index
    elif action == "simulate-start" or action in {"scan-start", "scan-stop", "settings-save"}:
        body = {}
    elif action == "output":
        body = {"expectedSessionId": args.session, "enabled": args.enabled}
    elif action == "setpoints":
        if not (0 <= args.voltage <= 30 and 0 <= args.current <= 10):
            _die("setpoints must be in range: voltage 0..30 V, current 0..10 A")
        if round(args.voltage, 3) != args.voltage or round(args.current, 3) != args.current:
            _die("setpoints allow at most three decimal places")
        body = {"expectedSessionId": args.session, "voltage": args.voltage, "current": args.current}
    elif action == "limits":
        if any(value <= 0 for value in (args.ovp, args.ocp, args.opp)):
            _die("simulation limits must be positive")
        body = {"expectedSessionId": args.session, "ovp": args.ovp, "ocp": args.ocp, "opp": args.opp}
    elif action in {"fault-clear", "record-start", "record-stop", "preset-apply"}:
        body = {"expectedSessionId": args.session}
    elif action == "refresh":
        body = {"meterIndex": args.meter_index, "waveIndex": args.wave_index}
    elif action == "preset-update":
        if not _valid_label(args.name):
            _die("preset name must contain 1..64 characters")
        if not (0 <= args.voltage <= 30 and 0 <= args.current <= 10):
            _die("preset setpoints must be in range: voltage 0..30 V, current 0..10 A")
        body = {"name": args.name.strip(), "voltage": args.voltage, "current": args.current,
                "enabled": args.enabled == "true"}
    else:
        raise AssertionError(action)
    if "{index}" in template:
        template = template.format(index=args.index)
    return method, body, template + ("?" + urlencode(query) if query else "")


def _redact_text(text: str) -> str:
    # Preserve session/revision IDs and whole UUIDs, but not a compact address in a name like DP200-... .
    text = re.sub(r"(?i)[0-9a-f]{64,}|dp200-[0-9a-f]{32}\b", "[redacted]", text)
    return re.sub(r"(?i)(?<![0-9a-f])(?:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})"
                  r"|(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}|[0-9a-f]{12})(?![0-9a-f])",
                  lambda match: match[1] or "[masked BLE address]", text)


def _mask_ble_addresses(value: object) -> object:
    if isinstance(value, str):
        return _redact_text(value)
    if isinstance(value, list):
        return [_mask_ble_addresses(item) for item in value]
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            name = str(key).lower()
            if name in {"authorization", "token", "dp200_api_token", "idempotency-key"}:
                item = "[redacted]"
            elif name == "address":
                item = "[masked BLE address]"
            else:
                item = _mask_ble_addresses(item)
            result[_redact_text(str(key))] = item
        return result
    return value


def _request(base_url: str, action: str, args: argparse.Namespace, *, token: str | None = None,
             transport=None) -> tuple[int, object | None, str]:
    status, data, detail = _send_request(base_url, action, args, token=token, transport=transport)
    # Apply the same diagnostics to inspect, preflight, direct requests and follow-up reads.
    if status == 401:
        _die("HTTP 401: Bearer authentication failed; check the current System-page token. Do not retry writes.",
             EXIT_HTTP)
    if status == 403:
        _die("HTTP 403: access denied by loopback/Host/Origin/Cookie policy. Do not retry writes.", EXIT_HTTP)
    code = data.get("code") if isinstance(data, dict) else None
    if status == 504 or code in ("operation_unknown", "operation_unconfirmed"):
        reason = "operation_unconfirmed" if code == "operation_unconfirmed" else "operation_unknown"
        _die(f"HTTP {status}: {reason}; outcome not confirmed; inspect state and do not retry",
             EXIT_HTTP if status != 200 else EXIT_CONFIRMATION)
    return status, data, detail


def _send_request(base_url: str, action: str, args: argparse.Namespace, *, token: str | None = None,
                  transport=None) -> tuple[int, object | None, str]:
    host, port, _ = _strict_base_url(base_url)
    method = "GET"
    body_obj = None
    if action in WRITE_ACTIONS:
        method, body_obj, path = _payload(action, args)
    else:
        method, path = READ_ACTIONS[action]
        if action in DP_READS:
            path += "?" + urlencode({"expectedSessionId": args.session})
        elif action == "samples":
            query = {"cursor": str(args.cursor), "limit": str(args.limit)}
            if args.epoch:
                try:
                    uuid.UUID(args.epoch)
                except ValueError:
                    _die("epoch must be a GUID")
                query["epoch"] = args.epoch
            path += "?" + urlencode(query)
        elif action == "logs":
            path += "?" + urlencode({"limit": args.limit})
        elif action == "trigger-samples":
            path += "?" + urlencode({"captureId": args.capture_id, "cursor": args.cursor, "limit": args.limit})

    auth = _token() if token is None else token
    headers = {"Authorization": "Bearer " + auth, "Accept": "application/json",
               "Connection": "close"}
    serialized = None
    if body_obj is not None:
        serialized = json.dumps(body_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(serialized) > MAX_BODY:
            _die("request body exceeds the API 64 KiB limit")
        headers["Content-Type"] = "application/json"
        headers["Idempotency-Key"] = "dp200-" + uuid.uuid4().hex
    try:
        if transport is None:  # isolated mock HTTP tests
            return _http_request(host, port, None, method, path, headers, serialized)
        return transport(method, path, headers, serialized)
    except (OSError, http.client.HTTPException, socket.timeout) as exc:
        _die(f"request failed or timed out ({type(exc).__name__}); operation outcome may be unknown; inspect state and do not retry", EXIT_TRANSPORT)


def _http_request(host, port, record, method, path, headers, serialized):
    conn = http.client.HTTPConnection(host, port, timeout=TIMEOUT)
    conn.connect()
    try:
        if record is not None:
            if (conn.sock is None or not _owns_port(record, conn.sock.getsockname()[1])
                    or not _host_matches(record)):
                _die("discovery: host changed; stop and check state, never retry uncertain writes")
        conn.request(method, path, body=serialized, headers=headers)
        response = conn.getresponse()
        if 300 <= response.status < 400:
            return response.status, None, "unexpected HTTP redirect (not followed)"
        data = response.read(MAX_RESPONSE + 1)
        if len(data) > MAX_RESPONSE:
            return response.status, None, "response exceeds 4 MiB limit"
        if not data:
            return response.status, None, ""
        try:
            return response.status, json.loads(data.decode("utf-8"), object_pairs_hook=_unique_object,
                                               parse_constant=_strict_json_constant), ""
        except (ValueError, RecursionError):
            return response.status, None, "response is not valid JSON"
    finally:
        conn.close()


def _action_preview(action: str, args: argparse.Namespace) -> dict:
    method, body, path = _payload(action, args)
    preview = {"method": method, "path": path, "body": body}
    if action == "ble-connect":
        preview["selectionMode"] = "device-name" if args.device_name is not None else "address"
        preview["selectedDeviceName"] = getattr(args, "resolved_device_name", args.device_name)
    # Do not include auth headers, key material, token, or unmasked BLE addresses.
    return _mask_ble_addresses(preview)


def _json_dump(value: object) -> None:
    print(json.dumps(_mask_ble_addresses(value), ensure_ascii=False, indent=2, sort_keys=True))


def _preflight(base_url: str, action: str, args: argparse.Namespace, *, token: str | None,
              transport=None) -> None:
    """Read and validate the current session immediately before session-scoped writes."""
    expected = getattr(args, "session", None)
    if action in {"automation-sequence-update", "automation-sweep-update", "automation-timer-update"}:
        status, automation, detail = _request(base_url, "automation", argparse.Namespace(), token=token,
                                              transport=transport)
        if status != 200 or detail or not isinstance(automation, dict):
            _die("automation status preflight failed; no program update sent", EXIT_HTTP)
        if automation.get("isRunning") is True:
            _die("stop automation before editing a program; no update sent")
        return
    if action in {"ble-connect", "replay-start", "replay-stop"}:
        status, state, detail = _request(base_url, "state", argparse.Namespace(), token=token, transport=transport)
        if status != 200 or detail or not isinstance(state, dict):
            _die("preflight state read failed; no write sent", EXIT_HTTP)
        if action == "ble-connect":
            if state.get("isConnected") is True:
                _die("disconnect the current session before connecting; no write sent")
            if state.get("isScanning") is not False:
                _die("stop or finish the BLE scan before connecting; no write sent")
            status, devices, detail = _request(base_url, "devices", argparse.Namespace(), token=token,
                                               transport=transport)
            if status != 200 or detail or not isinstance(devices, list):
                _die("BLE discovery preflight failed; no connection sent", EXIT_HTTP)
            fresh_devices = [device for device in devices if _ble_device_is_fresh(device)]
            if args.device_name is not None:
                matches = [device for device in fresh_devices if device.get("name") == args.device_name]
                if len(matches) != 1:
                    _die("device-name must match exactly one recently seen device after a completed BLE scan; no connection sent")
                args.address = _ble_address(matches[0]["address"])
                args.resolved_device_name = matches[0]["name"]
            else:
                address = _ble_address(args.address)
                matches = [device for device in fresh_devices if device.get("address") == address]
                if len(matches) != 1:
                    _die("address is not in the recent BLE discovery snapshot; complete a new scan; no connection sent")
                args.address = address
                args.resolved_device_name = matches[0]["name"]
            return
        if action == "replay-start":
            if state.get("isRecording") is True:
                _die("stop the active recording before starting replay; no replay sent")
            if state.get("isAutomationRunning") is True or state.get("isBusy") is True:
                _die("wait for active automation or output writes before replay; no replay sent")
            file_name = _replay_file_name(args.file_name)
            status, files, detail = _request(base_url, "replay-files", argparse.Namespace(), token=token,
                                             transport=transport)
            if status != 200 or detail or not isinstance(files, list):
                _die("replay file preflight failed; no replay sent", EXIT_HTTP)
            if not any(isinstance(item, dict) and item.get("fileName") == file_name for item in files):
                _die("file-name is not in the current replay file list; no replay sent")
            return
        if state.get("isReplaying") is not True:
            _die("no active replay was found; no stop request sent")
        return
    if action in {"automation-run", "automation-stop", "ble-disconnect", "emergency-stop"}:
        status, state, detail = _request(base_url, "state", argparse.Namespace(), token=token, transport=transport)
        if status != 200 or detail or not isinstance(state, dict):
            _die("preflight state read failed; no write sent", EXIT_HTTP)
        if state.get("sessionId") != expected:
            _die("preflight found a stale sessionId; reread state and obtain fresh user intent")
        if state.get("isConnected") is not True:
            _die("preflight requires the current connected session; no write sent")
        if action == "automation-run":
            controllable = state.get("canControl") is True or state.get("controlSurface") == "dp200-dedicated-edit"
            if (state.get("isReplaying") is not False or state.get("hasTelemetry") is not True
                    or state.get("isAutomationRunning") is not False or state.get("isBusy") is not False
                    or not controllable or "fault" not in state or state.get("fault") is not None):
                _die("automation requires a healthy, idle, live control session; no run sent")
            return
        if action == "automation-stop":
            if state.get("isReplaying") is True or state.get("isAutomationRunning") is not True:
                _die("no active automation run was found in this live session; no stop sent")
            return
        if action == "ble-disconnect":
            if state.get("isReplaying") is True or state.get("sourceKind") != "hardware":
                _die("disconnect requires the current live BLE hardware session; no request sent")
            if state.get("isScanning") is True:
                _die("stop BLE scanning before disconnecting; no request sent")
            if state.get("isRecording") is True:
                _die("stop the active recording before disconnecting; no request sent")
            return
        return
    if action == "trigger-config-update":
        status, snapshot, detail = _request(base_url, "trigger-status", argparse.Namespace(), token=token,
                                            transport=transport)
        if status != 200 or detail or not isinstance(snapshot, dict):
            _die("trigger status preflight failed; no configuration write sent", EXIT_HTTP)
        if snapshot.get("isArmed") is True or snapshot.get("isCapturing") is True:
            _die("trigger configuration cannot change while listening or capturing; no write sent")
        return
    if action == "simulate-start":
        status, state, detail = _request(base_url, "state", argparse.Namespace(), token=token, transport=transport)
        if status != 200 or detail or not isinstance(state, dict):
            _die("preflight state read failed; no write sent", EXIT_HTTP)
        if state.get("isConnected") is True:
            _die("preflight found an active session; disconnect it in the UI before starting simulation")
        return
    if action not in DP_DEVICE_WRITES and action not in {"output", "setpoints", "limits", "fault-clear", "preset-apply",
                      "record-start", "record-stop", "trigger-arm", "trigger-disarm"}:
        return
    status, state, detail = _request(base_url, "state", argparse.Namespace(), token=token, transport=transport)
    if status != 200 or detail or not isinstance(state, dict):
        _die("preflight state read failed; no write sent", EXIT_HTTP)
    if state.get("sessionId") != expected:
        _die("preflight found a stale sessionId; reread state and obtain fresh user intent")
    if state.get("isConnected") is not True or state.get("isReplaying") is True:
        _die("preflight requires a connected, non-replay session")
    source = state.get("sourceKind")
    if action in {"trigger-arm", "trigger-disarm"}:
        if (source not in {"hardware", "simulation"} or state.get("hasTelemetry") is not True
                or state.get("isReplaying") is not False):
            _die("trigger arm/disarm requires the current live non-replay telemetry session; no write sent")
        return
    if action in DP_DEVICE_WRITES:
        if (source != "hardware" or state.get("isSimulated") is not False or state.get("isReplaying") is not False
                or state.get("controlSurface") != "dp200-dedicated-edit" or state.get("hasTelemetry") is not True
                or state.get("model") != "DP200" or "fault" not in state or state["fault"] is not None
                or state.get("isBusy") is not False):
            _die("a ready, fault-free DP200 hardware session is required; no write sent")
        if action in DP_WRITES:
            patch = _payload(action, args)[1]["patch"]
            if state.get("outputOn") is not False and patch.keys() - {"backlightLevel", "screenOffLevel", "volumeLevel"}:
                _die("this device change requires output already off; no write sent")
        elif action in {"dp200-preset-select", "dp200-statistics-clear"} and state.get("outputOn") is not False:
            _die("this device change requires output already off; no write sent")
    elif action in {"limits", "fault-clear", "preset-apply"}:
        if source != "simulation" or state.get("isSimulated") is not True:
            _die("this endpoint is simulation-only; no write sent")
        if action in {"limits", "preset-apply"} and state.get("fault"):
            _die("simulation fault is latched; no write sent")
    elif action in {"output", "setpoints"}:
        if state.get("isAutomationRunning") is not False:
            _die("manual output and setpoints require automation to be idle; no write sent")
        if source == "simulation":
            if state.get("isSimulated") is not True or state.get("canControl") is not True:
                _die("simulation is not controllable; no write sent")
        elif source == "hardware":
            if (state.get("controlSurface") != "dp200-dedicated-edit"
                    or state.get("hasTelemetry") is not True):
                _die("DP200 dedicated measurement/edit channel is not ready; no write sent")
            if (action == "setpoints" and state.get("outputOn") is True
                    and args.voltage * args.current > 200):
                _die("setpoints exceed 200 W while output is on; no write sent")
        else:
            _die("output control requires a live simulation or DP200 hardware session")
        if source == "simulation" and state.get("fault") and action in {"output", "setpoints"}:
            _die("simulation fault is latched; use the simulation-only fault-clear action before changing output/settings")
        if action == "setpoints" and state.get("fault"):
            _die("fault is latched; setpoints are not allowed; no write sent")
        if action == "output" and args.enabled and state.get("fault"):
            _die("fault is latched; only real DP200 output-off is allowed; no write sent")
    elif action == "record-start":
        if state.get("hasTelemetry") is not True or source not in {"simulation", "hardware"}:
            _die("recording requires live simulation or hardware telemetry; no write sent")
        if state.get("isReplaying") is True or state.get("isScanning") is True:
            _die("wait for replay and BLE scan to finish before starting recording; no write sent")
        if state.get("isRecording") is True:
            _die("a recording is already active; no write sent")
    elif action == "record-stop":
        # Stopping only needs the current non-replay session and an active recorder.
        # Telemetry/source and scan state do not prevent the flush-and-stop request.
        if state.get("isRecording") is not True:
            _die("no recording is active; no write sent")


def _verify_settings_readback(base_url: str, action: str, args: argparse.Namespace, *, token: str,
                              transport=None) -> None:
    if action not in {"refresh", "preset-update"}:
        return
    status, observed, detail = _request(base_url, "settings", argparse.Namespace(), token=token,
                                        transport=transport)
    if status != 200 or detail or not isinstance(observed, dict):
        _die("settings write returned successfully, but follow-up settings read failed; do not retry",
             EXIT_CONFIRMATION)
    if action == "refresh":
        if observed.get("meterIndex") != args.meter_index or observed.get("waveIndex") != args.wave_index:
            _die("follow-up settings do not match refresh request; do not retry", EXIT_CONFIRMATION)
        return
    presets = observed.get("presets")
    if (not isinstance(presets, list) or args.index >= len(presets)
            or presets[args.index].get("name") != args.name.strip()
            or presets[args.index].get("voltage") != args.voltage
            or presets[args.index].get("current") != args.current
            or presets[args.index].get("enabled") is not (args.enabled == "true")):
        _die("follow-up preset does not match request; do not retry", EXIT_CONFIRMATION)


def _verify_state_readback(base_url: str, action: str, args: argparse.Namespace, *, token: str,
                          transport=None) -> None:
    if action not in {"output", "setpoints", "emergency-stop"}:
        return
    status, observed, detail = _request(base_url, "state", argparse.Namespace(), token=token, transport=transport)
    if status != 200 or detail or not isinstance(observed, dict):
        _die("operation returned confirmed, but follow-up state read failed; outcome needs manual verification; do not retry",
             EXIT_CONFIRMATION)
    if observed.get("sessionId") != args.session:
        _die("follow-up state belongs to a different session; operation confirmation is insufficient; do not retry",
             EXIT_CONFIRMATION)
    if action == "output" and _live_output(observed) is not args.enabled:
        _die("follow-up output state does not match request; operation is not confirmed; do not retry",
             EXIT_CONFIRMATION)
    if action == "setpoints" and (observed.get("voltageSetpoint") != args.voltage
                                   or observed.get("currentSetpoint") != args.current):
        _die("follow-up setpoints do not match request; operation is not confirmed; do not retry",
             EXIT_CONFIRMATION)
    if action == "emergency-stop" and _live_output(observed) is not False:
        _die("follow-up state does not confirm output-off; do not retry", EXIT_CONFIRMATION)


def _check_dp200(response, action, args, *, snapshot):
    def fail():
        _die("DP200 session, settings or confirmation invalid; inspect device, do not retry", EXIT_CONFIRMATION)
    def operation_receipt():
        receipt = {key: response.get(key) for key in ("operationId", "sessionId", "outcome", "state")}
        _check_operation_response(receipt, expected_session=args.session, expected_state_session=args.session,
                                  expected_connected=True, expected_replay=False)
        if receipt["state"].get("sourceKind") != "hardware":
            fail()

    if not isinstance(response, dict) or response.get("sessionId") != args.session:
        fail()
    if action == "dp200-details":
        details = response.get("details")
        required = ("model", "transport", "fullMetadata", "supportsPresetSelection", "supportsBluetoothName",
                    "supportsStatisticsClear", "supportsFullDeviceDetails", "supportsChannelState",
                    "supportsDroppedSamples")
        if (not snapshot or response.keys() != {"sessionId", "details"}
                or not isinstance(details, dict) or not all(key in details for key in required)
                or not isinstance(details["model"], str) or not isinstance(details["transport"], str)
                or any(type(details[key]) is not bool for key in required[2:])):
            fail()
        return
    if action == "dp200-bluetooth-name":
        if (not snapshot or response.keys() != {"sessionId", "revision", "name"}
                or not isinstance(response.get("revision"), str)
                or not re.fullmatch(r"[0-9a-fA-F]{32}", response.get("revision") or "")
                or not _valid_dp200_name(response.get("name"))):
            fail()
        return
    if action == "dp200-bluetooth-name-update":
        operation_receipt()
        if (response.keys() != {"operationId", "sessionId", "outcome", "state", "name"}
                or response.get("name") != args.name):
            fail()
        return
    if action == "dp200-statistics-clear":
        operation_receipt()
        if response.keys() != {"operationId", "sessionId", "outcome", "state"}:
            fail()
        return
    if snapshot:
        revision = response.get("revision")
        if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-fA-F]{32}", revision):
            fail()
    else:
        operation_receipt()
    if action in {"dp200-settings", "dp200-settings-update"}:
        rows = [response.get("settings")]
        fields = DP_SETTINGS
    else:
        rows = response.get("groups")
        if not isinstance(rows, list) or len(rows) != 10:
            fail()
        fields = {**DP_PRESET, "ovpMillivolts": (0, 30500), "index": (0, 9)}
        active = response.get("activeIndex")
        if "activeIndex" not in response or (active is not None and (type(active) is not int or not 0 <= active <= 9)):
            fail()
        if action == "dp200-preset-select" and active != args.index:
            fail()
        if action in DP_WRITES and (args.setMillivolts is not None or args.setMilliamps is not None):
            if active is None or active == args.index:
                fail()
        if any(not isinstance(g, dict) or g.get("index") != i for i, g in enumerate(rows)):
            fail()
    for row in rows:
        if not isinstance(row, dict) or row.keys() != fields.keys():
            fail()
        for name, bounds in fields.items():
            value = row[name]
            if bounds is None:
                if type(value) is not bool:
                    fail()
            elif type(value) is not int or not bounds[0] <= value <= bounds[1]:
                fail()
    observed = rows[getattr(args, "index", 0)]
    if action in DP_WRITES and any(observed[k] != v for k, v in _payload(action, args)[1]["patch"].items()):
        fail()


API_VERSION = "1.4.0"
OPENAPI_VERSION = "3.1.0"


def check_contract(contract: object) -> int:
    """Offline packaging check: accept OpenAPI bytes or a parsed document, raise ValueError on drift."""
    if isinstance(contract, bytes):
        contract = json.loads(contract, object_pairs_hook=_unique_object, parse_constant=_strict_json_constant)

    def lookup(*keys):
        value = contract
        for key in keys:
            if not isinstance(value, dict):
                return None
            value = value.get(key)
        return value

    if lookup("openapi") != OPENAPI_VERSION or lookup("info", "version") != API_VERSION:
        raise ValueError(f"expected OpenAPI {OPENAPI_VERSION}, API {API_VERSION}")
    security = [{"BearerAuth": []}]
    bearer = lookup("components", "securitySchemes", "BearerAuth")
    if (lookup("security") != security or not isinstance(bearer, dict)
            or bearer.get("type") != "http" or bearer.get("scheme") != "bearer"):
        raise ValueError("expected HTTP Bearer authentication")
    key = lookup("components", "parameters", "IdempotencyKey")
    if (not isinstance(key, dict) or key.get("name") != "Idempotency-Key"
            or key.get("in") != "header" or key.get("required") is not True):
        raise ValueError("expected a required Idempotency-Key header")

    expected = set(READ_ACTIONS.values()) | set(WRITE_ACTIONS.values())
    if (READ_ACTIONS.keys() & WRITE_ACTIONS.keys() or len(expected) != len(READ_ACTIONS) + len(WRITE_ACTIONS)
            or any(method != "GET" for method, _ in READ_ACTIONS.values())
            or any(method not in ("POST", "PUT") for method, _ in WRITE_ACTIONS.values())):
        raise ValueError("invalid read/write action mapping")
    paths = lookup("paths")
    if not isinstance(paths, dict) or paths.keys() != {path for _, path in expected}:
        raise ValueError("API paths differ from the bundled actions")
    for path, item in paths.items():
        if not isinstance(item, dict):
            raise ValueError("invalid path item")
        for verb, operation in item.items():
            if verb in ("summary", "description", "parameters", "servers") or verb.startswith("x-"):
                continue
            pair = (verb.upper(), path)
            if verb != verb.lower() or pair not in expected or not isinstance(operation, dict):
                raise ValueError("unexpected API method or operation")
            expected.remove(pair)
            if operation.get("security", security) != security:
                raise ValueError("operation overrides Bearer authentication")
            if not isinstance(lookup("paths", path, verb, "responses", "200"), dict):
                raise ValueError("missing HTTP 200 response")
            if verb != "get":
                params = operation.get("parameters")
                if (not isinstance(params, list) or {"$ref": "#/components/parameters/IdempotencyKey"} not in params
                        or lookup("paths", path, verb, "requestBody", "required") is not True
                        or not isinstance(lookup("paths", path, verb, "requestBody", "content", "application/json"), dict)):
                    raise ValueError("expected a keyed JSON write")
    if expected:
        raise ValueError("missing API method")
    return len(READ_ACTIONS) + len(WRITE_ACTIONS)


def _live_output(state: dict) -> bool | None:
    # Replay can coexist with a connected device. Neither replay nor a stale snapshot proves output off.
    source = state.get("sourceKind")
    output = state.get("outputOn")
    if (source in ("hardware", "simulation") and state.get("isConnected") is True
            and state.get("hasTelemetry") is True and state.get("isReplaying") is False
            and state.get("isSimulated") is (source == "simulation")
            and isinstance(state.get("sessionId"), str) and re.fullmatch(r"[0-9a-fA-F]{32}", state["sessionId"])
            and isinstance(output, bool)):
        return output
    return None


def _inspect(base_url: str, args: argparse.Namespace, auth: str, transport) -> int:
    def read(action: str) -> dict:
        status, data, detail = _request(base_url, action, args, token=auth, transport=transport)
        if status != 200 or detail or not isinstance(data, dict):
            _die(f"{action} check failed (HTTP {status}); check the current System page", EXIT_HTTP)
        return data

    contract = read("openapi")
    try:
        check_contract(contract)
    except ValueError as exc:
        _die(f"incompatible API ({exc}); use the skill bundled with this app", EXIT_HTTP)
    state = read("state")
    if (state.get("sourceKind") not in ("none", "hardware", "simulation", "replay")
            or not isinstance(state.get("isConnected"), bool) or not isinstance(state.get("hasTelemetry"), bool)):
        _die("unexpected state response", EXIT_HTTP)
    _json_dump({"apiVersion": API_VERSION, "sourceKind": state["sourceKind"],
                "isConnected": state["isConnected"], "hasTelemetry": state["hasTelemetry"],
                "outputOn": _live_output(state)})
    return 0


def run(args: argparse.Namespace, *, transport=None, token: str | None = None) -> int:
    _strict_base_url(args.base_url)
    if args.action in WRITE_ACTIONS and not args.write:
        _die("this action changes application/device state; add --write after reviewing the request")
    if args.action not in WRITE_ACTIONS and args.write:
        _die("--write applies only to a state-changing action")
    auth = _token() if token is None else token
    if args.action == "inspect":
        return _inspect(args.base_url, args, auth, transport)
    if args.action in WRITE_ACTIONS:
        if args.action == "dp200-settings-update" and args.autoOutputEnabled is not None:
            print("Power-on output behavior can energize a load at startup. Separate explicit authorization required.", file=sys.stderr)
        if args.action == "ble-connect":
            _preflight(args.base_url, args.action, args, token=auth, transport=transport)
            _json_dump({"action": "write request preview", **_action_preview(args.action, args)})
        else:
            _json_dump({"action": "write request preview", **_action_preview(args.action, args)})
            _preflight(args.base_url, args.action, args, token=auth, transport=transport)
    status, response, detail = _request(args.base_url, args.action, args, token=auth, transport=transport)
    if not 200 <= status < 300:
        code = response.get("code") if isinstance(response, dict) else None
        message = response.get("message") if isinstance(response, dict) else detail
        request_id = response.get("requestId") if isinstance(response, dict) else None
        _json_dump({"httpStatus": status, "code": code, "message": message, "requestId": request_id})
        return EXIT_HTTP
    if status != 200 or detail or response is None:
        if args.action in WRITE_ACTIONS:
            _die(f"HTTP {status}: invalid write response; outcome unknown; inspect state and do not retry",
                 EXIT_CONFIRMATION)
        _die(f"HTTP {status}: expected a valid JSON response", EXIT_HTTP)
    if args.action in DP_READS or args.action in DP_DEVICE_WRITES:
        _check_dp200(response, args.action, args, snapshot=args.action in DP_READS)
        if args.action in DP_WRITES:
            # Never refresh the user's revision before PUT. A new GET supersedes it.
            read = "dp200-settings" if args.action == "dp200-settings-update" else "dp200-presets"
            status, actual, detail = _request(args.base_url, read, args, token=auth, transport=transport)
            if status != 200 or detail:
                _die("DP200 follow-up read failed; inspect device, do not retry", EXIT_CONFIRMATION)
            _check_dp200(actual, args.action, args, snapshot=True)
            key = "settings" if read == "dp200-settings" else "groups"
            if response[key] != actual[key] or response.get("activeIndex") != actual.get("activeIndex"):
                _die("DP200 follow-up read differs; inspect device, do not retry", EXIT_CONFIRMATION)
        elif args.action == "dp200-preset-select":
            status, actual, detail = _request(args.base_url, "dp200-presets", args, token=auth, transport=transport)
            if status != 200 or detail:
                _die("DP200 follow-up read failed; inspect device, do not retry", EXIT_CONFIRMATION)
            _check_dp200(actual, args.action, args, snapshot=True)
            if response.get("groups") != actual.get("groups") or response.get("activeIndex") != actual.get("activeIndex"):
                _die("DP200 follow-up read differs; inspect device, do not retry", EXIT_CONFIRMATION)
        elif args.action == "dp200-bluetooth-name-update":
            status, actual, detail = _request(args.base_url, "dp200-bluetooth-name", args, token=auth,
                                               transport=transport)
            if status != 200 or detail:
                _die("DP200 Bluetooth name readback failed; inspect device, do not retry", EXIT_CONFIRMATION)
            if (not isinstance(actual, dict) or actual.get("sessionId") != args.session
                    or actual.get("name") != args.name or not isinstance(actual.get("revision"), str)
                    or not re.fullmatch(r"[0-9a-fA-F]{32}", actual["revision"])):
                _die("DP200 Bluetooth name readback differs; inspect device, do not retry", EXIT_CONFIRMATION)
        _json_dump(response)
        return 0
    if args.action in {"automation-sequence-update", "automation-sweep-update", "automation-timer-update"}:
        _check_automation_program_update(response, args.action, _payload(args.action, args)[1])
        _json_dump(response)
        return 0
    if args.action == "automation-programs":
        _check_automation_programs(response)
    elif args.action == "replay-files":
        _check_replay_files(response)
    elif args.action == "devices" and not isinstance(response, list):
        _die("BLE devices response must be an array", EXIT_CONFIRMATION)
    if args.action == "trigger-config":
        try:
            _validate_capture_rules(response)
        except SystemExit:
            _die("trigger configuration response is invalid", EXIT_CONFIRMATION)
    elif args.action == "trigger-status":
        _check_trigger_status(response)
    elif args.action == "trigger-captures":
        if not isinstance(response, list):
            _die("trigger captures response must be an array", EXIT_CONFIRMATION)
        for capture in response:
            _check_trigger_capture(capture)
    elif args.action == "trigger-samples":
        if (not isinstance(response, dict) or response.keys() != {"captureId", "nextCursor", "total", "samples"}
                or response.get("captureId") != args.capture_id or type(response.get("total")) is not int
                or not 0 <= response["total"] <= 500_000 or type(response.get("nextCursor")) is not int
                or not isinstance(response.get("samples"), list)
                or not 0 <= args.cursor <= response["total"]
                or not args.cursor <= response["nextCursor"] <= response["total"]
                or response["nextCursor"] - args.cursor != len(response["samples"])
                or len(response["samples"]) > args.limit):
            _die("trigger samples response does not match the requested page", EXIT_CONFIRMATION)
        for sample in response["samples"]:
            _check_trigger_sample(sample)
    if args.action in {"refresh", "preset-update"}:
        if not isinstance(response, dict):
            _die("settings write returned an unexpected response; inspect settings", EXIT_CONFIRMATION)
        if args.action == "refresh" and (response.get("meterIndex") != args.meter_index
                                          or response.get("waveIndex") != args.wave_index):
            _die("saved refresh settings do not match the request; inspect settings", EXIT_CONFIRMATION)
        if args.action == "preset-update":
            presets = response.get("presets")
            if (not isinstance(presets, list) or args.index >= len(presets)
                    or presets[args.index].get("name") != args.name.strip()
                    or presets[args.index].get("voltage") != args.voltage
                    or presets[args.index].get("current") != args.current
                    or presets[args.index].get("enabled") is not (args.enabled == "true")):
                _die("saved preset does not match the request; inspect settings", EXIT_CONFIRMATION)
        _verify_settings_readback(args.base_url, args.action, args, token=auth, transport=transport)
    elif args.action in WRITE_ACTIONS:
        if not isinstance(response, dict) or response.get("outcome") != "confirmed":
            _die("successful HTTP status without outcome=confirmed; inspect current state, do not retry", EXIT_CONFIRMATION)
        if args.action.startswith("trigger-"):
            _check_trigger_response(response, args.action, args)
        elif args.action == "ble-connect":
            _check_operation_response(response, expected_connected=True)
            state = response["state"]
            if (not isinstance(state.get("sessionId"), str) or not re.fullmatch(r"[a-fA-F0-9]{32}", state["sessionId"])
                    or state["sessionId"] != response["sessionId"]):
                _die("BLE connection response has no matching current session; inspect state and do not retry",
                     EXIT_CONFIRMATION)
        elif args.action == "ble-disconnect":
            _check_operation_response(response, expected_session=args.session, expected_connected=False)
            if response["state"].get("sessionId") not in {None, "none"}:
                _die("BLE disconnect response still reports an active session; inspect state and do not retry",
                     EXIT_CONFIRMATION)
        elif args.action == "emergency-stop":
            _check_operation_response(response, expected_session=args.session, expected_state_session=args.session,
                                      output_off=True)
        elif args.action == "automation-run":
            _check_operation_response(response, expected_session=args.session, expected_state_session=args.session,
                                      expected_automation=True)
        elif args.action == "automation-stop":
            _check_operation_response(response, expected_session=args.session, expected_state_session=args.session,
                                      expected_automation=False)
        elif args.action in {"replay-start", "replay-stop"}:
            replaying = args.action == "replay-start"
            _check_operation_response(response, expected_replay=replaying)
            if response["state"].get("sessionId") != response["sessionId"]:
                _die("replay confirmation session does not match its state; inspect state and do not retry",
                     EXIT_CONFIRMATION)
        else:
            expected = getattr(args, "session", None)
            _check_operation_response(response, expected_session=expected, expected_state_session=expected)
        state = response["state"]
        if args.action == "output" and _live_output(state) is not args.enabled:
            _die("confirmed response lacks matching live output; inspect device, do not retry", EXIT_CONFIRMATION)
        if args.action == "setpoints" and (state.get("voltageSetpoint") != args.voltage
                                           or state.get("currentSetpoint") != args.current):
            _die("confirmed response state does not match requested setpoints; inspect device, do not retry", EXIT_CONFIRMATION)
        _verify_state_readback(args.base_url, args.action, args, token=auth, transport=transport)
    # Do not publish a confirmed write before validating the receipt and any required readback.
    _json_dump(response)
    return 0


def _mock_contract() -> dict:
    # Minimal transport fixture. Packaging checks the real embedded document independently.
    paths = {}
    for method, path in (*READ_ACTIONS.values(), *WRITE_ACTIONS.values()):
        operation = {"responses": {"200": {"description": "OK"}}}
        if method != "GET":
            operation["parameters"] = [{"$ref": "#/components/parameters/IdempotencyKey"}]
            operation["requestBody"] = {"required": True, "content": {"application/json": {}}}
        paths.setdefault(path, {})[method.lower()] = operation
    return {"openapi": "3.1.0", "info": {"version": "1.4.0"}, "paths": paths,
            "security": [{"BearerAuth": []}], "components": {
                "securitySchemes": {"BearerAuth": {"type": "http", "scheme": "bearer"}},
                "parameters": {"IdempotencyKey": {"name": "Idempotency-Key", "in": "header", "required": True}}}}


class _MockHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    token = "A" * 64
    state = {"sessionId": "00000000000000000000000000000001", "sourceKind": "simulation",
             "controlSurface": "simulation-generic", "isConnected": True,
             "isSimulated": True, "isReplaying": False, "canControl": True, "isAutomationRunning": False,
             "isRecording": False, "isScanning": False, "isBusy": False, "fault": None, "hasTelemetry": True,
             "outputOn": False, "voltageSetpoint": 5.0, "currentSetpoint": 1.0,
             "limits": {"ovp": 31.0, "ocp": 10.5, "opp": 205.0}}
    automation_programs = {
        "sequence": {"loop": False, "loopCount": 1, "outputOffAtEnd": True, "groups": []},
        "sweep": {"target": "Voltage", "start": 1, "stop": 2, "step": 1,
                   "dwellSeconds": 0, "outputOffAtEnd": True},
        "timer": {"totalSeconds": 60, "outputOffAtEnd": True},
    }
    replay_files = [{"fileName": "offline-recording.csv", "sizeBytes": 10,
                     "lastWriteUtc": "2026-01-01T00:00:00Z"},
                    {"fileName": "uppercase-recording.CSV", "sizeBytes": 10,
                     "lastWriteUtc": "2026-01-01T00:00:00Z"}]
    ble_devices = [{"address": "AABBCCDDEEFF", "name": "DP200-A", "rssi": -40,
                    "lastSeenUtc": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}]
    automation_update_mismatch = False
    settings = {"voltageSetpoint": 5.0, "currentSetpoint": 1.0,
                "meterIndex": 1, "waveIndex": 1,
                "presets": [{"index": index, "name": f"Preset {index + 1}", "voltage": 5.0,
                            "current": 1.0, "enabled": False} for index in range(10)]}
    trigger_rules = {"matchMode": "All", "conditions": [{"signal": "Current", "comparison": "GreaterThan",
                      "threshold": 2, "upperThreshold": 0, "durationMilliseconds": 100, "enabled": True}],
                     "preTriggerSeconds": 30, "postTriggerSeconds": 15, "singleShot": True, "autoSave": True}
    trigger_status = {"isArmed": False, "isCapturing": False, "progress": 0.0, "status": "未布防",
                      "activeCaptureId": None, "canArm": True, "saveError": None}
    trigger_capture_id = "00000000-0000-0000-0000-000000000101"
    trigger_captures = [{"id": trigger_capture_id, "sessionId": "00000000000000000000000000000001",
                         "sourceKind": "simulation", "reason": "offline trigger", "triggeredAt": "2026-01-01T00:00:00Z",
                         "completedAt": "2026-01-01T00:00:01Z", "triggerIndex": 1, "preTriggerComplete": True,
                         "postTriggerComplete": True, "isComplete": True, "incompleteReason": None,
                         "csvFileName": None, "sampleCount": 3, "configuration": trigger_rules}]
    trigger_samples = [{"timestamp": "2026-01-01T00:00:00Z", "voltage": 5.0, "current": 1.0, "power": 5.0,
                        "temperature": 25.0, "energyWh": 0.1, "capacityAh": 0.01, "outputOn": False, "mode": 0},
                       {"timestamp": "2026-01-01T00:00:00.5Z", "voltage": 5.0, "current": 2.5, "power": 12.5,
                        "temperature": 25.0, "energyWh": 0.2, "capacityAh": 0.02, "outputOn": False, "mode": 0},
                       {"timestamp": "2026-01-01T00:00:01Z", "voltage": 5.0, "current": 2.7, "power": 13.5,
                        "temperature": 25.0, "energyWh": 0.3, "capacityAh": 0.03, "outputOn": False, "mode": 0}]
    seen_keys: set[str] = set()
    requests: list[tuple[str, str, dict | None]] = []
    request_keys: list[str] = []
    trigger_busy = False
    trigger_save_error: str | None = None

    def log_message(self, _format, *args):
        return

    def _send(self, status: int, payload: object) -> None:
        data = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _handle(self, method: str) -> None:
        auth = self.headers.get("Authorization")
        if auth != "Bearer " + self.token:
            self._send(401, {"code": "unauthorized", "message": "bad token", "requestId": "offline"})
            return
        length = int(self.headers.get("Content-Length", "0"))
        try:
            body = json.loads(self.rfile.read(length)) if length else None
        except ValueError:
            self._send(400, {"code": "invalid_json", "message": "invalid JSON", "requestId": "offline"})
            return
        key = self.headers.get("Idempotency-Key")
        if method != "GET":
            if not key or key in self.seen_keys:
                self._send(409, {"code": "duplicate_operation", "message": "duplicate", "requestId": "offline"})
                return
            self.seen_keys.add(key)
            self.request_keys.append(key)
        request_target = self.path
        path = urlsplit(request_target).path
        self.requests.append((method, request_target, body))
        if path.startswith("/api/v1/trigger/") and method != "GET" and self.trigger_busy:
            self._send(409, {"code": "busy", "message": "busy", "requestId": "offline"})
        elif path.startswith("/api/v1/trigger/") and path != "/api/v1/trigger/samples" and urlsplit(request_target).query:
            self._send(422, {"code": "invalid_request", "message": "unexpected query", "requestId": "offline"})
        elif path == "/api/v1/trigger/config" and method == "GET":
            self._send(200, self.trigger_rules)
        elif path == "/api/v1/trigger/config" and method == "PUT":
            if self.trigger_status["isArmed"] or self.trigger_status["isCapturing"]:
                self._send(409, {"code": "trigger_armed", "message": "armed", "requestId": "offline"})
            else:
                _MockHandler.trigger_rules = body
                operation = {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                             "outcome": "confirmed", "state": dict(self.state)}
                self._send(200, operation)
        elif path == "/api/v1/trigger/status" and method == "GET":
            self._send(200, dict(self.trigger_status))
        elif path == "/api/v1/trigger/captures" and method == "GET":
            self._send(200, self.trigger_captures)
        elif path == "/api/v1/trigger/samples" and method == "GET":
            try:
                query = parse_qs(urlsplit(request_target).query, keep_blank_values=True, strict_parsing=True)
                if set(query) != {"captureId", "cursor", "limit"} or any(len(values) != 1 for values in query.values()):
                    raise ValueError
                capture_id = str(uuid.UUID(query["captureId"][0]))
                cursor, limit = int(query["cursor"][0]), int(query["limit"][0])
                if capture_id != self.trigger_capture_id or not 0 <= cursor <= len(self.trigger_samples) or not 1 <= limit <= 2000:
                    raise ValueError
            except (ValueError, KeyError):
                self._send(422, {"code": "invalid_request", "message": "invalid capture query", "requestId": "offline"})
                return
            end = min(cursor + limit, len(self.trigger_samples))
            self._send(200, {"captureId": capture_id, "nextCursor": end, "total": len(self.trigger_samples),
                             "samples": self.trigger_samples[cursor:end]})
        elif path == "/api/v1/trigger/arm" and method == "POST":
            if body.get("expectedSessionId") != self.state["sessionId"]:
                self._send(409, {"code": "stale_session", "message": "stale", "requestId": "offline"})
            elif (self.state.get("sourceKind") not in {"hardware", "simulation"}
                  or self.state.get("hasTelemetry") is not True or self.state.get("isReplaying") is not False):
                self._send(409, {"code": "no_live_telemetry", "message": "no live telemetry", "requestId": "offline"})
            elif self.trigger_status["isArmed"]:
                self._send(409, {"code": "trigger_armed", "message": "armed", "requestId": "offline"})
            else:
                self.trigger_status.update(isArmed=True, canArm=False, status="已布防")
                self._send(200, {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                                 "outcome": "confirmed", "state": dict(self.state)})
        elif path == "/api/v1/trigger/disarm" and method == "POST":
            if body.get("expectedSessionId") != self.state["sessionId"]:
                self._send(409, {"code": "stale_session", "message": "stale", "requestId": "offline"})
            elif (self.state.get("sourceKind") not in {"hardware", "simulation"}
                  or self.state.get("hasTelemetry") is not True or self.state.get("isReplaying") is not False):
                self._send(409, {"code": "no_live_telemetry", "message": "no live telemetry", "requestId": "offline"})
            elif not self.trigger_status["isArmed"]:
                self._send(409, {"code": "trigger_not_armed", "message": "not armed", "requestId": "offline"})
            else:
                self.trigger_status.update(isArmed=False, canArm=True, status="未布防")
                self._send(200, {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                                 "outcome": "confirmed", "state": dict(self.state)})
        elif path == "/api/v1/trigger/save" and method == "POST":
            if self.trigger_save_error:
                self._send(409, {"code": self.trigger_save_error, "message": "save failed", "requestId": "offline"})
            elif not any(row["id"] == body.get("captureId") for row in self.trigger_captures):
                self._send(409, {"code": "capture_not_found", "message": "capture missing", "requestId": "offline"})
            else:
                self._send(200, {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                                 "outcome": "confirmed", "state": dict(self.state)})
        elif path == "/api/v1/automation" and method == "GET":
            self._send(200, {"isRunning": self.state.get("isAutomationRunning") is True})
        elif path == "/api/v1/automation/programs" and method == "GET":
            self._send(200, self.automation_programs)
        elif path.startswith("/api/v1/automation/programs/") and method == "PUT":
            kind = path.rsplit("/", 1)[-1]
            if kind not in {"sequence", "sweep", "timer"}:
                self._send(404, {"code": "not_found", "message": "not found", "requestId": "offline"})
            elif self.state.get("isAutomationRunning") is True:
                self._send(409, {"code": "busy", "message": "automation running", "requestId": "offline"})
            else:
                self.automation_programs[kind] = body
                result = dict(self.automation_programs)
                if self.automation_update_mismatch:
                    result[kind] = dict(body, **{"outputOffAtEnd": not body["outputOffAtEnd"]})
                self._send(200, result)
        elif path == "/api/v1/automation/run" and method == "POST":
            if body.get("expectedSessionId") != self.state.get("sessionId"):
                self._send(409, {"code": "stale_session", "message": "stale", "requestId": "offline"})
            else:
                self.state["isAutomationRunning"] = True
                self._send(200, {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                                 "outcome": "confirmed", "state": dict(self.state)})
        elif path == "/api/v1/automation/stop" and method == "POST":
            if body.get("expectedSessionId") != self.state.get("sessionId"):
                self._send(409, {"code": "stale_session", "message": "stale", "requestId": "offline"})
            else:
                self.state["isAutomationRunning"] = False
                self._send(200, {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                                 "outcome": "confirmed", "state": dict(self.state)})
        elif path == "/api/v1/replay/files" and method == "GET":
            self._send(200, self.replay_files)
        elif path == "/api/v1/replay/start" and method == "POST":
            if body.get("fileName") not in {item["fileName"] for item in self.replay_files}:
                self._send(409, {"code": "replay_file_not_found", "message": "missing", "requestId": "offline"})
            else:
                self.state["isReplaying"] = True
                self._send(200, {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                                 "outcome": "confirmed", "state": dict(self.state)})
        elif path == "/api/v1/replay/stop" and method == "POST":
            if self.state.get("isReplaying") is not True:
                self._send(409, {"code": "replay_not_active", "message": "not active", "requestId": "offline"})
            else:
                self.state["isReplaying"] = False
                self._send(200, {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                                 "outcome": "confirmed", "state": dict(self.state)})
        elif path == "/api/v1/ble/devices" and method == "GET":
            self._send(200, self.ble_devices)
        elif path == "/api/v1/ble/connect" and method == "POST":
            address = body.get("address")
            if not any(item.get("address") == address for item in self.ble_devices):
                self._send(409, {"code": "device_stale", "message": "stale", "requestId": "offline"})
            else:
                self.state.update(sessionId="00000000000000000000000000000002", sourceKind="hardware",
                                  controlSurface="dp200-dedicated-edit", isConnected=True, isSimulated=False,
                                  isReplaying=False, canControl=False, hasTelemetry=True, fault=None, isBusy=False)
                self._send(200, {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                                 "outcome": "confirmed", "state": dict(self.state)})
        elif path == "/api/v1/ble/disconnect" and method == "POST":
            session_id = self.state.get("sessionId")
            if body.get("expectedSessionId") != session_id:
                self._send(409, {"code": "stale_session", "message": "stale", "requestId": "offline"})
            else:
                self.state.update(sessionId=None, sourceKind="none", isConnected=False, isSimulated=False,
                                  canControl=False, hasTelemetry=False)
                self._send(200, {"operationId": str(uuid.uuid4()), "sessionId": session_id,
                                 "outcome": "confirmed", "state": dict(self.state)})
        elif path == "/api/v1/recording/start" and method == "POST":
            if body.get("expectedSessionId") != self.state.get("sessionId"):
                self._send(409, {"code": "stale_session", "message": "stale", "requestId": "offline"})
            elif self.state.get("isScanning") is True:
                self._send(409, {"code": "busy", "message": "scan active", "requestId": "offline"})
            elif (self.state.get("isReplaying") is True
                  or self.state.get("hasTelemetry") is not True):
                self._send(409, {"code": "no_live_telemetry", "message": "no live telemetry", "requestId": "offline"})
            elif self.state.get("isRecording") is True:
                self._send(409, {"code": "already_recording", "message": "already recording", "requestId": "offline"})
            else:
                self.state["isRecording"] = True
                self._send(200, {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                                 "outcome": "confirmed", "state": dict(self.state)})
        elif path == "/api/v1/recording/stop" and method == "POST":
            if body.get("expectedSessionId") != self.state.get("sessionId"):
                self._send(409, {"code": "stale_session", "message": "stale", "requestId": "offline"})
            elif self.state.get("isRecording") is not True:
                self._send(409, {"code": "not_recording", "message": "not recording", "requestId": "offline"})
            else:
                self.state["isRecording"] = False
                self._send(200, {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                                 "outcome": "confirmed", "state": dict(self.state)})
        elif path == "/api/v1/control/emergency-stop" and method == "POST":
            if body.get("expectedSessionId") != self.state.get("sessionId"):
                self._send(409, {"code": "stale_session", "message": "stale", "requestId": "offline"})
            else:
                self.state.update(outputOn=False, isReplaying=False, isAutomationRunning=False)
                self._send(200, {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                                 "outcome": "confirmed", "state": dict(self.state)})
        elif path == "/openapi.json" and method == "GET":
            self._send(200, _mock_contract())
        elif path == "/api/v1/state":
            self._send(200, self.state)
        elif path == "/api/v1/telemetry/samples":
            self._send(200, {"sourceKind": "simulation", "epoch": "00000000-0000-0000-0000-000000000001",
                             "requestedCursor": 0, "nextCursor": 2, "oldestCursor": 0,
                             "lostSamples": 0, "samples": [{"voltage": 5}, {"voltage": 5.1}]})
        elif path == "/api/v1/settings":
            self._send(200, self.settings)
        elif path == "/api/v1/settings/refresh" and method == "PUT":
            self.settings["meterIndex"] = body["meterIndex"]
            self.settings["waveIndex"] = body["waveIndex"]
            self._send(200, self.settings)
        elif re.fullmatch(r"/api/v1/settings/presets/\d+", path) and method == "PUT":
            index = int(path.rsplit("/", 1)[-1])
            if body.get("name") == "bad":
                self._send(422, {"code": "invalid_request", "message": "bad preset", "requestId": "offline"})
                return
            self.settings["presets"][index] = {"index": index, "name": body["name"].strip(),
                                                "voltage": body["voltage"], "current": body["current"],
                                                "enabled": body["enabled"]}
            self._send(200, self.settings)
        elif path == "/api/v1/control/setpoints" and method == "PUT":
            if body.get("expectedSessionId") != self.state["sessionId"]:
                self._send(409, {"code": "stale_session", "message": "stale", "requestId": "offline"})
                return
            voltage, current = body.get("voltage"), body.get("current")
            if not isinstance(voltage, (int, float)) or not 0 <= voltage <= 30 or not isinstance(current, (int, float)) or not 0 <= current <= 10:
                self._send(422, {"code": "invalid_request", "message": "out of range", "requestId": "offline"})
                return
            self.state["voltageSetpoint"] = voltage
            self.state["currentSetpoint"] = current
            operation = {"operationId": str(uuid.uuid4()), "sessionId": self.state["sessionId"],
                         "outcome": "confirmed", "state": dict(self.state)}
            self._send(200, operation)
        elif path == "/api/v1/settings/presets/0":
            self._send(422, {"code": "invalid_request", "message": "bad preset", "requestId": "offline"})
        else:
            self._send(404, {"code": "not_found", "message": "not found", "requestId": "offline"})

    do_GET = lambda self: self._handle("GET")
    do_POST = lambda self: self._handle("POST")
    do_PUT = lambda self: self._handle("PUT")


@contextlib.contextmanager
def _mock_server():
    _MockHandler.seen_keys = set()
    _MockHandler.requests = []
    _MockHandler.request_keys = []
    _MockHandler.trigger_busy = False
    _MockHandler.trigger_save_error = None
    _MockHandler.state = dict(_MockHandler.state)
    server = ThreadingHTTPServer(("127.0.0.1", 0), _MockHandler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", _MockHandler
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def _check_client_safety(parser, expect, base, mock):
    """In-memory transport only: assert the entire request sequence as well as the public output."""
    import io

    contract = _mock_contract()
    state = dict(mock.state)
    action = parser.parse_args(["--base-url", base, "inspect"])
    contract_get = ("GET", "/openapi.json")
    state_get = ("GET", "/api/v1/state")
    address = mock.ble_devices[0]["address"]
    secret = "Bearer " + mock.token
    calls = []

    def exercise(args, *replies):
        calls.clear()
        out, err = io.StringIO(), io.StringIO()

        def transport(method, path, headers, body):
            if headers.get("Authorization") != secret or mock.token in path:
                raise AssertionError("expected Bearer header only")
            if method == "GET" and (body is not None or "Idempotency-Key" in headers):
                raise AssertionError("unexpected write metadata on GET")
            if method != "GET" and (not headers.get("Idempotency-Key") or headers.get("Content-Type") != "application/json"):
                raise AssertionError("missing keyed JSON write headers")
            calls.append((method, path))
            reply = replies[len(calls) - 1]  # An extra request or retry fails the test.
            if isinstance(reply, Exception):
                raise reply
            return reply if isinstance(reply, tuple) else (200, reply, "")

        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                rc = run(args, token=mock.token, transport=transport)
            except SystemExit as exc:
                rc = exc.code
        text = out.getvalue() + err.getvalue()
        if mock.token in text or address in text:
            raise AssertionError("sensitive fixture leaked in client output")
        return rc, out.getvalue(), err.getvalue()

    expect("1.4.0 operation coverage", len(READ_ACTIONS) == 18 and len(WRITE_ACTIONS) == 32
           and check_contract(json.dumps(contract).encode()) == 50)
    for name in (*WRITE_ACTIONS, *READ_ACTIONS, "inspect"):
        args = argparse.Namespace(base_url=base, action=name, write=name not in WRITE_ACTIONS)
        rc, out, _ = exercise(args)
        expect(name + " rejects incorrect write mode before any request", rc == EXIT_USAGE and not out and not calls)
    for label, argv in [("no abbreviated --write", ["--w", "scan-start"]),
                        ("parser masks credentials and addresses", ["scan-start", "--token", mock.token, address])]:
        try:
            with contextlib.redirect_stderr(io.StringIO()) as err:
                parser.parse_args(argv)
        except SystemExit as exc:
            expect(label, exc.code == EXIT_USAGE and mock.token not in err.getvalue() and address not in err.getvalue())
        else:
            expect(label, False)

    for label, patch, output in [
        ("live hardware", dict(sourceKind="hardware", isSimulated=False, canControl=False, outputOn=True), True),
        ("hardware off", dict(sourceKind="hardware", isSimulated=False, canControl=False), False),
        ("no session", dict(sourceKind="none", sessionId="none", isConnected=False, hasTelemetry=False), None),
        ("disconnected", dict(isConnected=False), None), ("no telemetry", dict(hasTelemetry=False), None),
        ("replay", dict(sourceKind="replay", isReplaying=True), None),
        ("replay flag on a live source", dict(isReplaying=True), None),
        ("invalid replay flag", dict(isReplaying=0), None), ("inconsistent simulation", dict(isSimulated=False), None),
        ("sentinel session", dict(sessionId="none"), None), ("malformed session", dict(sessionId="invalid"), None),
        ("unknown output", dict(outputOn=None), None), ("non-boolean output", dict(outputOn=0), None),
    ]:
        rc, out, _ = exercise(action, contract, dict(state, **patch))
        expect("inspect " + label, rc == 0 and calls == [contract_get, state_get] and json.loads(out)["outputOn"] is output)
    for label, change in [
        ("API version", lambda c: c["info"].update(version="1.3.0")),
        ("OpenAPI version", lambda c: c.update(openapi="3.0.3")),
        ("missing route", lambda c: c["paths"].pop("/api/v1/state")),
        ("missing shared-path method", lambda c: c["paths"]["/api/v1/dp200/settings"].pop("put")),
        ("extra method", lambda c: c["paths"]["/api/v1/state"].update(delete={})),
        ("missing security", lambda c: c.pop("security")),
        ("wrong scheme", lambda c: c["components"]["securitySchemes"]["BearerAuth"].update(scheme="basic")),
        ("anonymous operation", lambda c: c["paths"]["/openapi.json"]["get"].update(security=[])),
        ("missing write key", lambda c: c["paths"]["/api/v1/control/output"]["put"].pop("parameters")),
    ]:
        bad = _mock_contract()
        change(bad)
        rc, out, err = exercise(action, bad)
        expect("inspect rejects " + label, rc == EXIT_HTTP and not out and "incompatible API" in err
               and calls == [contract_get])
    for invalid in (None, [], dict(state, isConnected=1), dict(state, hasTelemetry="false"), dict(state, sourceKind="other")):
        rc, out, _ = exercise(action, contract, invalid)
        expect("inspect rejects invalid state", rc == EXIT_HTTP and not out and calls == [contract_get, state_get])

    echoed = {"message": secret + " DP200-" + address, "requestId": str(uuid.uuid4())}
    for status, reason in ((401, "authentication failed"), (403, "access denied"), (302, "check failed")):
        for prefix in ([], [contract]):
            rc, out, err = exercise(action, *prefix, (status, echoed, ""))
            expect("inspect stops on HTTP " + str(status), rc == EXIT_HTTP and not out and reason in err
                   and str(status) in err and calls == [contract_get, state_get][:len(prefix) + 1])
    read = parser.parse_args(["--base-url", base, "devices"])
    rc, out, _ = exercise(read, [dict(echoed, address=address, name="DP200-" + address)])
    expect("read output masks embedded secrets and addresses", rc == 0 and "[redacted]" in out
           and "[masked BLE address]" in out and echoed["requestId"] in out)
    rc, out, _ = exercise(read, (409, echoed, ""))
    expect("HTTP error output is masked", rc == EXIT_HTTP and "[redacted]" in out and "[masked BLE address]" in out)

    connect = parser.parse_args(["--base-url", base, "--write", "ble-connect", "--address", address])
    peer = dict(mock.ble_devices[0], name=secret + " DP200-" + address, lastSeenUtc=datetime.now(timezone.utc).isoformat())
    rc, out, err = exercise(connect, dict(state, isConnected=False), [peer], (401, echoed, ""))
    expect("masked BLE preview and explicit authentication failure without retry", rc == EXIT_HTTP
           and "authentication failed" in err and "[redacted]" in out and "[masked BLE address]" in out
           and calls == [state_get, READ_ACTIONS["devices"], WRITE_ACTIONS["ble-connect"]])

    off = parser.parse_args(["--base-url", base, "--write", "output", "--session", state["sessionId"], "--off"])
    receipt = dict(operationId=str(uuid.uuid4()), sessionId=state["sessionId"], outcome="confirmed", state=state)
    for reply, expected in [((504, dict(echoed, code="operation_unknown"), ""), EXIT_HTTP),
                            (socket.timeout(secret), EXIT_TRANSPORT), (dict(receipt, outcome="unknown"), EXIT_CONFIRMATION),
                            ((202, receipt, ""), EXIT_CONFIRMATION), ((200, None, "invalid JSON"), EXIT_CONFIRMATION),
                            ({"outcome": "confirmed"}, EXIT_CONFIRMATION),
                            (dict(receipt, state=dict(state, isReplaying=True)), EXIT_CONFIRMATION)]:
        rc, out, err = exercise(off, state, reply)
        expect("unconfirmed write is never repeated or printed as confirmed", rc == expected and "do not retry" in err
               and "outcome" not in out and calls == [state_get, WRITE_ACTIONS["output"]])
    for request in (off, parser.parse_args(["--base-url", base, "--write", "emergency-stop", "--session", state["sessionId"]])):
        rc, out, _ = exercise(request, state, receipt, dict(state, hasTelemetry=False))
        expect(request.action + " cannot confirm off from stale readback", rc == EXIT_CONFIRMATION and "outcome" not in out
               and calls == [state_get, WRITE_ACTIONS[request.action], state_get])


def self_test() -> int:
    checks = 0

    def expect(name: str, predicate: bool) -> None:
        nonlocal checks
        checks += 1
        if not predicate:
            raise AssertionError(name)
        print(f"PASS {name}")

    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / (uuid.uuid4().hex + ".json")
        record = dict(schemaVersion=1, product="PowerSupplyStudio", appVersion="1.0.5", apiVersion=API_VERSION,
                      instanceId=path.stem, pid=1, startedFileTime="123", port=12345)
        path.write_text(json.dumps(record), encoding="utf-8")
        expect("read runtime descriptor", _record(path) == record)
        for field, invalid in [("schemaVersion", True), ("apiVersion", "0.0.0"), ("product", "other"),
                               ("instanceId", uuid.uuid4().hex), ("pid", True), ("port", 65536),
                               ("startedFileTime", 123), ("path", "untrusted")]:
            path.write_text(json.dumps({**record, field: invalid}), encoding="utf-8")
            expect("reject invalid runtime " + field, _record(path) is None)
        for data in (b"{" , b" " * 4097, b'{"port":1,' + json.dumps(record).encode()[1:]):
            path.write_bytes(data)
            expect("reject malformed runtime descriptor", _record(path) is None)

    parser = make_parser()
    sequence = {"loop": False, "loopCount": 1, "outputOffAtEnd": True,
                "groups": [{"name": "g", "repeatCount": 1,
                            "steps": [{"name": "s", "voltage": 5, "current": 1,
                                       "output": False, "dwellSeconds": 0}]}]}
    sweep = {"target": "Voltage", "start": 1, "stop": 2, "step": 1,
             "dwellSeconds": 0, "outputOffAtEnd": True}
    timer = {"totalSeconds": 1, "outputOffAtEnd": True}
    session = "00000000000000000000000000000001"
    update_args = [
        ("automation-sequence-update", ["--program-json", json.dumps(sequence)], "PUT",
         "/api/v1/automation/programs/sequence", sequence),
        ("automation-sweep-update", ["--program-json", json.dumps(sweep)], "PUT",
         "/api/v1/automation/programs/sweep", sweep),
        ("automation-timer-update", ["--program-json", json.dumps(timer)], "PUT",
         "/api/v1/automation/programs/timer", timer),
        ("automation-run", ["--session", session, "--program", "sequence"], "POST",
         "/api/v1/automation/run", {"expectedSessionId": session, "program": "sequence"}),
        ("automation-stop", ["--session", session], "POST",
         "/api/v1/automation/stop", {"expectedSessionId": session}),
        ("replay-start", ["--file-name", "capture.csv"], "POST",
         "/api/v1/replay/start", {"fileName": "capture.csv"}),
        ("replay-stop", [], "POST", "/api/v1/replay/stop", {}),
        ("ble-connect", ["--address", "AABBCCDDEEFF"], "POST",
         "/api/v1/ble/connect", {"address": "AABBCCDDEEFF"}),
        ("ble-disconnect", ["--session", session], "POST",
         "/api/v1/ble/disconnect", {"expectedSessionId": session}),
        ("emergency-stop", ["--session", session], "POST",
         "/api/v1/control/emergency-stop", {"expectedSessionId": session}),
        ("record-start", ["--session", session], "POST",
         "/api/v1/recording/start", {"expectedSessionId": session}),
        ("record-stop", ["--session", session], "POST",
         "/api/v1/recording/stop", {"expectedSessionId": session}),
    ]
    def unexpected_request(*_):
        raise AssertionError("read-only gate allowed a request")

    for action, options, expected_method, expected_path, expected_body in update_args:
        args = parser.parse_args(["--base-url", "http://127.0.0.1:1", action, *options])
        expect(action + " builds exact 1.4.0 method/path/body",
               _payload(action, args) == (expected_method, expected_body, expected_path))
        try:
            run(args, token=_MockHandler.token, transport=unexpected_request)
        except SystemExit as exc:
            gated = exc.code == EXIT_USAGE
        else:
            gated = False
        expect(action + " requires --write before any request", gated)

    try:
        _replay_file_name("bench-recording.csv")
        replay_valid = True
    except SystemExit:
        replay_valid = False
    expect("accept a normal listed CSV basename", replay_valid)
    try:
        _replay_file_name("../bench-recording.csv")
        replay_path_rejected = False
    except SystemExit as exc:
        replay_path_rejected = exc.code == EXIT_USAGE
    expect("reject replay directory traversal", replay_path_rejected)
    try:
        _replay_file_name("bench-recording.CSV")
        replay_case_accepted = True
    except SystemExit:
        replay_case_accepted = False
    expect("accept uppercase CSV extension returned by the current backend", replay_case_accepted)

    partial = dict(sweep, start=0, stop=19.9995, step=0.001)
    expect("allow 20000 sweep points with a partial final interval", _validate_sweep_program(partial) == partial)
    expect("names use the same UTF-16 bound as host", _valid_label("组" * 64) and not _valid_label("😀" * 33) and not _valid_label(" "))
    malformed_target = dict(sweep, target=[])
    try:
        _validate_sweep_program(malformed_target)
        malformed_target_rejected = False
    except SystemExit as exc:
        malformed_target_rejected = exc.code == EXIT_USAGE
    expect("reject non-string sweep target with normal validation", malformed_target_rejected)
    tiny_step = dict(sweep, step=1e-320)
    try:
        _validate_sweep_program(tiny_step)
        tiny_step_rejected = False
    except SystemExit as exc:
        tiny_step_rejected = exc.code == EXIT_USAGE
    expect("reject extremely small sweep step without overflowing", tiny_step_rejected)

    masked = _mask_ble_addresses({"address": "AABBCCDDEEFF",
                                  "message": "peer AABBCCDDEEFF op 00000000-0000-0000-0000-123456789abc"})
    expect("mask BLE addresses without corrupting operation UUIDs",
           masked == {"address": "[masked BLE address]",
                      "message": "peer [masked BLE address] op 00000000-0000-0000-0000-123456789abc"})

    programs = {"sequence": sequence, "sweep": sweep, "timer": timer}
    _check_automation_program_update(programs, "automation-sequence-update", sequence)
    expect("accept an automation program PUT response matching the request", True)
    try:
        _check_automation_program_update({**programs, "sequence": {**sequence, "loop": True}},
                                         "automation-sequence-update", sequence)
        mismatch_rejected = False
    except SystemExit as exc:
        mismatch_rejected = exc.code == EXIT_CONFIRMATION
    expect("reject an automation program PUT response that differs from the request", mismatch_rejected)

    with _mock_server() as (base, mock):
        parser = make_parser()
        import io
        inspect_args = parser.parse_args(["--base-url", base, "inspect"])
        with contextlib.redirect_stdout(io.StringIO()) as output:
            result = run(inspect_args, token=mock.token)
        expect("inspect reads only contract then state and returns a compact snapshot",
               result == 0 and mock.requests == [("GET", "/openapi.json", None), ("GET", "/api/v1/state", None)]
               and json.loads(output.getvalue()) == {"apiVersion": API_VERSION, "sourceKind": "simulation",
                   "isConnected": True, "hasTelemetry": True, "outputOn": False})
        mock.requests.clear()
        _check_client_safety(parser, expect, base, mock)
        state_args = parser.parse_args(["--base-url", base, "state"])
        expect("read state snapshot from temporary mock", run(state_args, token=mock.token) == 0)
        initial_state = dict(mock.state)

        mock.requests.clear()
        programs_args = parser.parse_args(["--base-url", base, "automation-programs"])
        expect("read current automation programs from mock",
               run(programs_args, token=mock.token) == 0
               and mock.requests == [("GET", "/api/v1/automation/programs", None)])
        sequence_args = parser.parse_args(["--base-url", base, "--write", "automation-sequence-update",
                                           "--program-json", json.dumps(sequence)])
        mock.requests.clear()
        expect("automation program update uses preflight and exact PUT body",
               run(sequence_args, token=mock.token) == 0
               and mock.requests == [("GET", "/api/v1/automation", None),
                                     ("PUT", "/api/v1/automation/programs/sequence", sequence)])
        for kind, program in (("sweep", sweep), ("timer", timer)):
            action = "automation-" + kind + "-update"
            args = parser.parse_args(["--base-url", base, "--write", action,
                                      "--program-json", json.dumps(program)])
            mock.requests.clear()
            expect(action + " uses preflight and exact PUT body",
                   run(args, token=mock.token) == 0
                   and mock.requests == [("GET", "/api/v1/automation", None),
                                         ("PUT", "/api/v1/automation/programs/" + kind, program)])
        mock.state["isAutomationRunning"] = True
        mock.requests.clear()
        try:
            run(sequence_args, token=mock.token)
            busy_update_code = 0
        except SystemExit as exc:
            busy_update_code = exc.code
        expect("program edit is refused while automation is active",
               busy_update_code == EXIT_USAGE and mock.requests == [("GET", "/api/v1/automation", None)])
        mock.state["isAutomationRunning"] = False
        mock.automation_update_mismatch = True
        mock.requests.clear()
        try:
            run(sequence_args, token=mock.token)
            mismatch_code = 0
        except SystemExit as exc:
            mismatch_code = exc.code
        mock.automation_update_mismatch = False
        expect("automation program mismatch is reported without retry",
               mismatch_code == EXIT_CONFIRMATION and len(mock.requests) == 2
               and mock.requests[-1][0:2] == ("PUT", "/api/v1/automation/programs/sequence"))

        run_args = parser.parse_args(["--base-url", base, "--write", "automation-run",
                                      "--session", session, "--program", "sequence"])
        mock.state["isBusy"] = True
        mock.requests.clear()
        try:
            run(run_args, token=mock.token)
            busy_run_code = 0
        except SystemExit as exc:
            busy_run_code = exc.code
        expect("automation run is refused while another operation is busy",
               busy_run_code == EXIT_USAGE and mock.requests == [("GET", "/api/v1/state", None)])
        mock.state["isBusy"] = False
        mock.requests.clear()
        expect("automation run preflights live session and confirms exact route",
               run(run_args, token=mock.token) == 0
               and mock.requests == [("GET", "/api/v1/state", None),
                                     ("POST", "/api/v1/automation/run",
                                      {"expectedSessionId": session, "program": "sequence"})]
               and mock.state["isAutomationRunning"] is True)
        stop_args = parser.parse_args(["--base-url", base, "--write", "automation-stop", "--session", session])
        mock.requests.clear()
        expect("automation stop confirms safe idle state",
               run(stop_args, token=mock.token) == 0
               and mock.requests == [("GET", "/api/v1/state", None),
                                     ("POST", "/api/v1/automation/stop", {"expectedSessionId": session})]
               and mock.state["isAutomationRunning"] is False)

        replay_files_args = parser.parse_args(["--base-url", base, "replay-files"])
        mock.requests.clear()
        expect("read and validate replay files from mock",
               run(replay_files_args, token=mock.token) == 0
               and mock.requests == [("GET", "/api/v1/replay/files", None)])
        replay_start_args = parser.parse_args(["--base-url", base, "--write", "replay-start",
                                               "--file-name", "uppercase-recording.CSV"])
        mock.state["isRecording"] = True
        mock.requests.clear()
        try:
            run(replay_start_args, token=mock.token)
            recording_replay_code = 0
        except SystemExit as exc:
            recording_replay_code = exc.code
        expect("replay start is refused while recording without sending a replay request",
               recording_replay_code == EXIT_USAGE
               and mock.requests == [("GET", "/api/v1/state", None)])
        mock.state["isRecording"] = False
        mock.requests.clear()
        expect("replay start requires listed basename and confirms replay state",
               run(replay_start_args, token=mock.token) == 0
               and mock.requests == [("GET", "/api/v1/state", None),
                                     ("GET", "/api/v1/replay/files", None),
                                     ("POST", "/api/v1/replay/start", {"fileName": "uppercase-recording.CSV"})]
               and mock.state["isReplaying"] is True)
        replay_stop_args = parser.parse_args(["--base-url", base, "--write", "replay-stop"])
        mock.requests.clear()
        expect("replay stop sends required empty object and confirms restoration",
               run(replay_stop_args, token=mock.token) == 0
               and mock.requests == [("GET", "/api/v1/state", None),
                                     ("POST", "/api/v1/replay/stop", {})]
               and mock.state["isReplaying"] is False)

        mock.state.update(sessionId=None, sourceKind="none", isConnected=False, isSimulated=False,
                          canControl=False, hasTelemetry=False, isReplaying=False, isAutomationRunning=False)
        connect_args = parser.parse_args(["--base-url", base, "--write", "ble-connect", "--device-name", "DP200-A"])
        mock.requests.clear()
        expect("BLE connect resolves a unique fresh device name",
               run(connect_args, token=mock.token) == 0
               and mock.requests == [("GET", "/api/v1/state", None), ("GET", "/api/v1/ble/devices", None),
                                     ("POST", "/api/v1/ble/connect", {"address": "AABBCCDDEEFF"})]
               and mock.state["isConnected"] is True
               and _action_preview("ble-connect", connect_args)["selectedDeviceName"] == "DP200-A")
        mock.state.update(sessionId=None, sourceKind="none", isConnected=False, isSimulated=False,
                          canControl=False, hasTelemetry=False)
        mock.state["isScanning"] = True
        mock.requests.clear()
        try:
            run(connect_args, token=mock.token)
            scanning_code = 0
        except SystemExit as exc:
            scanning_code = exc.code
        expect("BLE connect is refused while discovery is still scanning",
               scanning_code == EXIT_USAGE and mock.requests == [("GET", "/api/v1/state", None)])
        mock.state["isScanning"] = False
        mock.ble_devices[0]["lastSeenUtc"] = (datetime.now(timezone.utc) + timedelta(seconds=1)).isoformat().replace("+00:00", "Z")
        mock.requests.clear()
        try:
            run(connect_args, token=mock.token)
            future_device_code = 0
        except SystemExit as exc:
            future_device_code = exc.code
        expect("BLE connect refuses future discovery results",
               future_device_code == EXIT_USAGE
               and mock.requests == [("GET", "/api/v1/state", None), ("GET", "/api/v1/ble/devices", None)])
        mock.ble_devices[0]["lastSeenUtc"] = (datetime.now(timezone.utc) - timedelta(seconds=16)).isoformat().replace("+00:00", "Z")
        mock.requests.clear()
        try:
            run(connect_args, token=mock.token)
            stale_device_code = 0
        except SystemExit as exc:
            stale_device_code = exc.code
        expect("BLE connect refuses 16-second-old discovery results",
               stale_device_code == EXIT_USAGE
               and mock.requests == [("GET", "/api/v1/state", None), ("GET", "/api/v1/ble/devices", None)])
        mock.ble_devices[0]["lastSeenUtc"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        mock.ble_devices = [*mock.ble_devices, dict(mock.ble_devices[0], address="112233445566")]
        mock.requests.clear()
        try:
            run(connect_args, token=mock.token)
            ambiguous_code = 0
        except SystemExit as exc:
            ambiguous_code = exc.code
        expect("duplicate BLE names are refused before connection",
               ambiguous_code == EXIT_USAGE
               and mock.requests == [("GET", "/api/v1/state", None), ("GET", "/api/v1/ble/devices", None)])
        mock.ble_devices = mock.ble_devices[:1]
        mock.state.update(sessionId="00000000000000000000000000000002", sourceKind="hardware",
                          controlSurface="dp200-dedicated-edit", isConnected=True, isSimulated=False,
                          isReplaying=False, canControl=False, hasTelemetry=True, isAutomationRunning=False)
        disconnect_args = parser.parse_args(["--base-url", base, "--write", "ble-disconnect", "--session",
                                             "00000000000000000000000000000002"])
        mock.requests.clear()
        expect("BLE disconnect confirms current hardware session release",
               run(disconnect_args, token=mock.token) == 0
               and mock.requests == [("GET", "/api/v1/state", None),
                                     ("POST", "/api/v1/ble/disconnect",
                                      {"expectedSessionId": "00000000000000000000000000000002"})]
               and mock.state["isConnected"] is False)
        mock.state.update(sessionId=session, sourceKind="hardware", controlSurface="dp200-dedicated-edit",
                          isConnected=True, isSimulated=False, isReplaying=False, canControl=False,
                          hasTelemetry=True, isAutomationRunning=False, outputOn=True)
        emergency_args = parser.parse_args(["--base-url", base, "--write", "emergency-stop", "--session", session])
        mock.requests.clear()
        expect("emergency stop confirms output-off readback",
               run(emergency_args, token=mock.token) == 0
               and mock.requests == [("GET", "/api/v1/state", None),
                                     ("POST", "/api/v1/control/emergency-stop", {"expectedSessionId": session}),
                                     ("GET", "/api/v1/state", None)]
               and mock.state["outputOn"] is False)
        record_start_args = parser.parse_args(["--base-url", base, "--write", "record-start", "--session", session])
        record_stop_args = parser.parse_args(["--base-url", base, "--write", "record-stop", "--session", session])
        mock.state = dict(initial_state)
        mock.requests.clear()
        expect("record start preflights live telemetry and confirms start",
               run(record_start_args, token=mock.token) == 0
               and mock.requests == [("GET", "/api/v1/state", None),
                                     ("POST", "/api/v1/recording/start", {"expectedSessionId": session})]
               and mock.state["isRecording"] is True)
        mock.state["isScanning"] = True
        mock.requests.clear()
        expect("record stop remains available while scanning and confirms stop",
               run(record_stop_args, token=mock.token) == 0
               and mock.requests == [("GET", "/api/v1/state", None),
                                     ("POST", "/api/v1/recording/stop", {"expectedSessionId": session})]
               and mock.state["isRecording"] is False)
        mock.state["isScanning"] = False

        def expect_record_preflight_rejection(name, args, updates):
            previous = {key: mock.state[key] for key in updates}
            mock.state.update(updates)
            mock.requests.clear()
            try:
                run(args, token=mock.token)
                code = 0
            except SystemExit as exc:
                code = exc.code
            mock.state.update(previous)
            expect(name, code == EXIT_USAGE and mock.requests == [("GET", "/api/v1/state", None)])

        expect_record_preflight_rejection("record start rejects missing live telemetry",
                                         record_start_args, {"hasTelemetry": False})
        expect_record_preflight_rejection("record start rejects replay telemetry",
                                         record_start_args, {"isReplaying": True})
        expect_record_preflight_rejection("record start rejects an active BLE scan",
                                         record_start_args, {"isScanning": True})
        expect_record_preflight_rejection("record start rejects an already active recording",
                                         record_start_args, {"isRecording": True})
        expect_record_preflight_rejection("record stop rejects when no recording is active",
                                         record_stop_args, {"isRecording": False})

        mock.state = initial_state

        wave_args = parser.parse_args(["--base-url", base, "samples", "--cursor", "0", "--limit", "2"])
        expect("read waveform samples from temporary mock", run(wave_args, token=mock.token) == 0)

        for action in ("trigger-config", "trigger-status", "trigger-captures"):
            mock.requests.clear()
            args = parser.parse_args(["--base-url", base, action])
            expect(action + " read from mock", run(args, token=mock.token) == 0
                   and mock.requests == [("GET", READ_ACTIONS[action][1], None)])
        capture_args = parser.parse_args(["--base-url", base, "trigger-samples", "--capture-id",
                                          mock.trigger_capture_id, "--cursor", "1", "--limit", "1"])
        expect("trigger samples use exact captureId/cursor/limit and page metadata",
               run(capture_args, token=mock.token) == 0
               and mock.requests[-1][1] == "/api/v1/trigger/samples?captureId=" + mock.trigger_capture_id + "&cursor=1&limit=1")
        for seconds in (0, 0xffffffff):
            expect("accept unsigned trigger work counter", _check_trigger_sample(dict(mock.trigger_samples[0], workSeconds=seconds)) is None)
        for seconds in (-1, 0x100000000, 0.5, True, None):
            try:
                _check_trigger_sample(dict(mock.trigger_samples[0], workSeconds=seconds))
            except SystemExit as exc:
                expect("reject invalid trigger work counter", exc.code == EXIT_CONFIRMATION)
            else:
                expect("invalid trigger work counter accepted", False)
        expect("accept restored replay metadata", _check_trigger_capture(dict(mock.trigger_captures[0], sourceKind="replay")) is None)
        invalid_sample = dict(mock.trigger_samples[0])
        invalid_sample.pop("mode")
        try:
            _check_trigger_sample(invalid_sample)
        except SystemExit as exc:
            expect("reject trigger sample missing its declared mode field", exc.code == EXIT_CONFIRMATION)
        else:
            expect("reject trigger sample missing its declared mode field", False)
        invalid_capture = dict(mock.trigger_captures[0])
        invalid_capture.pop("sampleCount")
        try:
            _check_trigger_capture(invalid_capture)
        except SystemExit as exc:
            expect("reject trigger metadata missing sampleCount", exc.code == EXIT_CONFIRMATION)
        else:
            expect("reject trigger metadata missing sampleCount", False)

        def exercise_trigger(args, api_base, mock_handler):
            try:
                return run(args, token=mock_handler.token)
            except SystemExit as exc:
                return exc.code

        rules = dict(mock.trigger_rules, preTriggerSeconds=20)
        rules_json = json.dumps(rules, separators=(",", ":"))
        config_args = parser.parse_args(["--base-url", base, "--write", "trigger-config-update", "--rules-json", rules_json])
        try:
            _capture_rules_from_json(json.dumps({**rules, "conditions": [{"signal": "current"}]}))
        except SystemExit as exc:
            expect("reject incomplete and non-PascalCase trigger condition enum", exc.code == EXIT_USAGE)
        else:
            expect("reject incomplete and non-PascalCase trigger condition enum", False)
        connection_loss_rules = dict(rules, conditions=[dict(mock.trigger_rules["conditions"][0],
                                                               signal="ConnectionLoss", comparison="GreaterThan",
                                                               threshold=1, durationMilliseconds=1)])
        try:
            _validate_capture_rules(connection_loss_rules)
        except SystemExit as exc:
            expect("reject nonzero duration for instantaneous ConnectionLoss", exc.code == EXIT_USAGE)
        else:
            expect("reject nonzero duration for instantaneous ConnectionLoss", False)
        connection_loss_rules["conditions"][0]["durationMilliseconds"] = 0
        expect("accept zero-duration ConnectionLoss event", _validate_capture_rules(connection_loss_rules) is connection_loss_rules)
        negative_voltage_rules = dict(rules, conditions=[dict(mock.trigger_rules["conditions"][0],
                                                              signal="Voltage", threshold=-1)])
        try:
            _validate_capture_rules(negative_voltage_rules)
        except SystemExit as exc:
            expect("reject negative non-slew trigger threshold", exc.code == EXIT_USAGE)
        else:
            expect("reject negative non-slew trigger threshold", False)
        negative_slew_rules = dict(rules, conditions=[dict(mock.trigger_rules["conditions"][0],
                                                           signal="CurrentSlewRate", threshold=-1,
                                                           upperThreshold=1)])
        expect("accept negative CurrentSlewRate threshold", _validate_capture_rules(negative_slew_rules) is negative_slew_rules)
        try:
            _capture_rules_from_json('{"matchMode":"All","matchMode":"Any"}')
        except SystemExit as exc:
            expect("reject duplicate CaptureRuleSet JSON property", exc.code == EXIT_USAGE)
        else:
            expect("reject duplicate CaptureRuleSet JSON property", False)
        mock.requests.clear()
        key_start = len(mock.request_keys)
        expect("trigger rule replacement is direct CaptureRuleSet and confirmed",
               run(config_args, token=mock.token) == 0 and mock.trigger_rules == rules
               and mock.requests == [("GET", "/api/v1/trigger/status", None),
                                     ("PUT", "/api/v1/trigger/config", rules)])

        mock.state["canControl"] = False
        arm_args = parser.parse_args(["--base-url", base, "--write", "trigger-arm", "--session", mock.state["sessionId"]])
        expect("trigger arm accepts live telemetry without checking canControl",
               run(arm_args, token=mock.token) == 0 and mock.trigger_status["isArmed"] is True
               and mock.requests[-1] == ("POST", "/api/v1/trigger/arm", {"expectedSessionId": mock.state["sessionId"]}))
        mock.requests.clear()
        expect("trigger configuration blocked while armed before PUT",
               exercise_trigger(config_args, base, mock) == EXIT_USAGE
               and mock.requests == [("GET", "/api/v1/trigger/status", None)])
        disarm_args = parser.parse_args(["--base-url", base, "--write", "trigger-disarm", "--session", mock.state["sessionId"]])
        expect("trigger disarm returns confirmed operation",
               run(disarm_args, token=mock.token) == 0 and mock.trigger_status["isArmed"] is False
               and mock.requests[-1] == ("POST", "/api/v1/trigger/disarm", {"expectedSessionId": mock.state["sessionId"]}))
        save_args = parser.parse_args(["--base-url", base, "--write", "trigger-save", "--capture-id", mock.trigger_capture_id])
        mock.requests.clear()
        expect("trigger save accepts only captureId and confirms fixed-path save",
               run(save_args, token=mock.token) == 0
               and mock.requests == [("POST", "/api/v1/trigger/save", {"captureId": mock.trigger_capture_id})])
        trigger_keys = mock.request_keys[key_start:]
        expect("trigger write operations each receive independent idempotency keys",
               len(trigger_keys) == 4 and len(set(trigger_keys)) == 4)

        host, port, _ = _strict_base_url(base)
        query_conn = http.client.HTTPConnection(host, port, timeout=TIMEOUT)
        query_conn.request("GET", "/api/v1/trigger/status?unexpected=1",
                           headers={"Authorization": "Bearer " + mock.token})
        query_response = query_conn.getresponse()
        query_error = json.loads(query_response.read())
        query_conn.close()
        expect("trigger status rejects unrelated query parameters",
               query_response.status == 422 and query_error["code"] == "invalid_request")

        mock.trigger_save_error = "save_failed"
        mock.requests.clear()
        expect("save failure is surfaced without retry",
               exercise_trigger(save_args, base, mock) == EXIT_HTTP
               and mock.requests == [("POST", "/api/v1/trigger/save", {"captureId": mock.trigger_capture_id})])
        mock.trigger_save_error = None
        missing_save = parser.parse_args(["--base-url", base, "--write", "trigger-save", "--capture-id",
                                          "00000000-0000-0000-0000-000000000999"])
        mock.requests.clear()
        expect("missing capture returns nonzero without retry",
               exercise_trigger(missing_save, base, mock) == EXIT_HTTP
               and len(mock.requests) == 1 and mock.requests[0][0:2] == ("POST", "/api/v1/trigger/save"))
        not_armed_args = parser.parse_args(["--base-url", base, "--write", "trigger-disarm", "--session", mock.state["sessionId"]])
        mock.requests.clear()
        expect("disarm while unarmed surfaces trigger_not_armed",
               exercise_trigger(not_armed_args, base, mock) == EXIT_HTTP
               and len(mock.requests) == 2 and mock.requests[-1][0:2] == ("POST", "/api/v1/trigger/disarm"))
        mock.trigger_busy = True
        mock.requests.clear()
        expect("busy trigger write is not retried",
               exercise_trigger(arm_args, base, mock) == EXIT_HTTP
               and len(mock.requests) == 2 and mock.requests[-1][0:2] == ("POST", "/api/v1/trigger/arm"))
        mock.trigger_busy = False
        mock.state["canControl"] = True

        set_args = parser.parse_args(["--base-url", base, "--write", "setpoints", "--session",
                                      mock.state["sessionId"], "--voltage", "7.25", "--current", "0.5"])
        expect("simulation setpoints written and state readback confirmed",
               run(set_args, token=mock.token) == 0
               and mock.state["voltageSetpoint"] == 7.25 and mock.state["currentSetpoint"] == 0.5)

        refresh_args = parser.parse_args(["--base-url", base, "--write", "refresh",
                                          "--meter-index", "0", "--wave-index", "2"])
        expect("refresh settings saved and read back",
               run(refresh_args, token=mock.token) == 0
               and mock.settings["meterIndex"] == 0 and mock.settings["waveIndex"] == 2)

        preset_args = parser.parse_args(["--base-url", base, "--write", "preset-update", "--index", "0",
                                         "--name", "Bench", "--voltage", "6", "--current", "0.5", "--enabled", "true"])
        expect("preset write and readback match", run(preset_args, token=mock.token) == 0
               and mock.settings["presets"][0]["name"] == "Bench"
               and mock.settings["presets"][0]["enabled"] is True)

        bad_token_status, bad_token_body, _ = _send_request(base, "state", state_args, token="B" * 64)
        expect("unauthorized error path", bad_token_status == 401 and bad_token_body.get("code") == "unauthorized")

        host, port, _ = _strict_base_url(base)
        invalid_json_conn = http.client.HTTPConnection(host, port, timeout=TIMEOUT)
        invalid_json_conn.request("POST", "/api/v1/simulation/start", body=b"{",
                                  headers={"Authorization": "Bearer " + mock.token,
                                           "Content-Type": "application/json",
                                           "Idempotency-Key": "self-test-invalid-json"})
        invalid_json_response = invalid_json_conn.getresponse()
        invalid_json_body = json.loads(invalid_json_response.read())
        invalid_json_conn.close()
        expect("invalid JSON error path", invalid_json_response.status == 400
               and invalid_json_body.get("code") == "invalid_json")

        duplicate_key = "self-test-duplicate-key"
        first_headers = {"Authorization": "Bearer " + mock.token, "Idempotency-Key": duplicate_key,
                         "Content-Type": "application/json", "Accept": "application/json"}
        first_status, _, _ = _request(base, "setpoints", set_args, token=mock.token)
        expect("successful setpoint request reached mock once", first_status == 200)
        # Exercise duplicate-key rejection directly against a fresh request body.
        body = json.dumps({"expectedSessionId": mock.state["sessionId"], "voltage": 7.25, "current": 0.5}).encode()
        host, port, _ = _strict_base_url(base)
        conn = http.client.HTTPConnection(host, port, timeout=TIMEOUT)
        conn.request("PUT", "/api/v1/control/setpoints", body=body, headers=first_headers)
        duplicate_first = conn.getresponse()
        duplicate_first.read()
        conn.request("PUT", "/api/v1/control/setpoints", body=body, headers=first_headers)
        duplicate_response = conn.getresponse()
        duplicate_data = json.loads(duplicate_response.read())
        conn.close()
        expect("reused idempotency key rejected without reapplying", duplicate_response.status == 409
               and duplicate_data["code"] == "duplicate_operation")

        fail_args = parser.parse_args(["--base-url", base, "--write", "preset-update", "--index", "0",
                                       "--name", "bad", "--voltage", "500", "--current", "1", "--enabled", "true"])
        try:
            run(fail_args, token=mock.token)
        except SystemExit as exc:
            expect("client rejects out-of-range preset value", exc.code == EXIT_USAGE)
        else:
            expect("client rejects out-of-range preset value", False)

        api_error_args = parser.parse_args(["--base-url", base, "--write", "preset-update", "--index", "0",
                                            "--name", "bad", "--voltage", "5", "--current", "1", "--enabled", "true"])
        invalid_response_status, invalid_response, _ = _request(base, "preset-update", api_error_args,
                                                                 token=mock.token)
        expect("HTTP API validation error branch", invalid_response_status == 422
               and invalid_response["code"] == "invalid_request")

        code = run(api_error_args, token=mock.token)
        expect("HTTP/API failure returns nonzero exit status", code == EXIT_HTTP)

        session = uuid.uuid4().hex
        revisions = {}
        state = dict(mock.state, sourceKind="hardware", model="DP200", sessionId=session, isSimulated=False,
                     fault=None, isBusy=False, isAutomationRunning=True, controlSurface="dp200-dedicated-edit")
        settings = dict(overpowerDeciwatts=1000, overheatCelsius=70, reverseProtectionEnabled=True,
                        backlightLevel=10, screenOffLevel=0, volumeLevel=1, autoOutputEnabled=True, panelLocked=True)
        groups = [dict(index=i, setMillivolts=4900, setMilliamps=100, ovpMillivolts=6000,
                       ocpMilliamps=450) for i in range(10)]
        details = {
            "model": "DP200", "deviceType": 257, "hardwareVersionRaw": 12, "firmwareVersionRaw": 24,
            "firmwareCount": 1, "runFlag": 160, "year": 25, "month": 3, "day": 9,
            "bootVersion": 1, "appVersion": 2, "serialNumber": "******ABCD", "transport": "USB HID",
            "sdkVersion": "1.1.0", "channelState": 0, "droppedSamples": 0, "fullMetadata": True,
            "supportsPresetSelection": True, "supportsBluetoothName": True,
            "supportsStatisticsClear": True, "supportsFullDeviceDetails": True,
            "supportsChannelState": True, "supportsDroppedSamples": True,
        }
        bluetooth_name = "DP200"
        calls = []
        active_index = 0
        write_error = None

        def offline(method, path, headers, data):
            nonlocal active_index, bluetooth_name
            body = json.loads(data) if data else None
            calls.append((method, path, body))
            if path == "/api/v1/state":
                return 200, state, ""
            resource = path.split("?")[0]
            if method == "GET":
                assert path.endswith("?expectedSessionId=" + session)
                if resource == "/api/v1/dp200/details":
                    return 200, {"sessionId": session, "details": details}, ""
                revisions[resource] = uuid.uuid4().hex
                if resource == "/api/v1/dp200/bluetooth-name":
                    return 200, {"sessionId": session, "revision": revisions[resource], "name": bluetooth_name}, ""
            elif resource == "/api/v1/dp200/statistics/clear":
                assert method == "POST" and headers.get("Idempotency-Key")
                assert body == {"expectedSessionId": session}
                return 200, {"sessionId": session, "operationId": str(uuid.uuid4()),
                             "outcome": "confirmed", "state": state}, ""
            elif resource.startswith("/api/v1/dp200/presets/") and resource.endswith("/select"):
                assert method == "POST" and headers.get("Idempotency-Key")
                assert set(body) == {"expectedSessionId", "expectedRevision"} and body["expectedSessionId"] == session
                if revisions.pop("/api/v1/dp200/presets", None) != body["expectedRevision"]:
                    return 409, {"code": "stale_revision"}, ""
                if write_error == "timeout":
                    raise socket.timeout()
                if write_error == "busy":
                    return 409, {"code": "busy"}, ""
                index = int(resource.split("/api/v1/dp200/presets/", 1)[1].split("/")[0])
                if write_error != "mismatch":
                    active_index = index
                return 200, {"sessionId": session, "operationId": str(uuid.uuid4()), "outcome": "confirmed",
                             "state": state, "activeIndex": active_index, "groups": groups}, ""
            elif resource == "/api/v1/dp200/bluetooth-name":
                assert method == "PUT" and headers.get("Idempotency-Key")
                assert set(body) == {"expectedSessionId", "expectedRevision", "name"} and body["expectedSessionId"] == session
                if revisions.pop(resource, None) != body["expectedRevision"]:
                    return 409, {"code": "stale_revision"}, ""
                if write_error == "timeout":
                    raise socket.timeout()
                if write_error == "busy":
                    return 409, {"code": "busy"}, ""
                name = body["name"] + "-X" if write_error == "name_mismatch" else body["name"]
                if write_error not in ("mismatch", "name_mismatch"):
                    bluetooth_name = name
                return 200, {"sessionId": session, "operationId": str(uuid.uuid4()), "outcome": "confirmed",
                             "state": state, "name": name}, ""
            payload = {"sessionId": session}
            if method == "GET":
                assert path.endswith("?expectedSessionId=" + session)
                revisions[resource] = uuid.uuid4().hex
                payload.update(revision=revisions[resource])
            else:
                assert method == "PUT" and headers.get("Idempotency-Key")
                if revisions.pop(resource, None) != body["expectedRevision"]:
                    return 409, {"code": "stale_revision"}, ""
                if write_error == "timeout":
                    raise socket.timeout()
                if write_error == "busy":
                    return 409, {"code": "busy"}, ""
                if write_error != "mismatch":
                    target = groups[body["index"]] if "index" in body else settings
                    target.update(body["patch"])
                payload.update(operationId=str(uuid.uuid4()), outcome="confirmed", state=state)
                if write_error == "missing operationId":
                    del payload["operationId"]
            if resource == "/api/v1/dp200/settings":
                payload.update(settings=settings)
            else:
                assert resource == "/api/v1/dp200/presets"
                payload.update(groups=groups, activeIndex=active_index)
            return 200, payload, ""

        def exercise(args):
            calls.clear()
            try:
                return run(args, transport=offline, token=mock.token)
            except SystemExit as exc:
                return exc.code

        def write_args(action, *options):
            args = ["--base-url", base, "--write", action, "--session", session]
            if action in DP_WRITES:
                args.extend(["--revision", revisions[WRITE_ACTIONS[action][1]]])
            elif action == "dp200-preset-select":
                args.extend(["--revision", revisions["/api/v1/dp200/presets"]])
            elif action == "dp200-bluetooth-name-update":
                args.extend(["--revision", revisions["/api/v1/dp200/bluetooth-name"]])
            return parser.parse_args([*args, *options])

        for action in sorted(DP_READS):
            args = parser.parse_args(["--base-url", base, action, "--session", session])
            expect(action + " read during automation", exercise(args) == 0
                   and calls == [("GET", READ_ACTIONS[action][1] + "?expectedSessionId=" + session, None)])

        for action, options, patch in [
            ("dp200-settings-update", ["--volume-level", "0"], {"volumeLevel": 0}),
            ("dp200-settings-update", ["--auto-output-enabled", "false"], {"autoOutputEnabled": False}),
            ("dp200-settings-update", ["--panel-locked", "false"], {"panelLocked": False}),
            ("dp200-preset-update", ["--index", "9", "--set-millivolts", "5000"], {"setMillivolts": 5000}),
            ("dp200-preset-update", ["--index", "9", "--ocp-milliamps", "500"], {"ocpMilliamps": 500})
        ]:
            state["outputOn"] = "volumeLevel" in patch
            args = write_args(action, *options)
            body = dict(expectedSessionId=session, expectedRevision=args.revision, patch=patch)
            if action == "dp200-preset-update":
                body.update(index=9)
            path = WRITE_ACTIONS[action][1]
            expect(action + " during automation: exact patch and independent readback", exercise(args) == 0
                   and calls == [("GET", "/api/v1/state", None), ("PUT", path, body),
                                 ("GET", path + "?expectedSessionId=" + session, None)])

        state["outputOn"] = False
        select = write_args("dp200-preset-select", "--index", "2")
        expect("dp200-preset-select uses POST, expected revision and re-reads active group",
               exercise(select) == 0 and calls == [
                   ("GET", "/api/v1/state", None),
                   ("POST", "/api/v1/dp200/presets/2/select",
                    {"expectedSessionId": session, "expectedRevision": select.revision}),
                   ("GET", "/api/v1/dp200/presets?expectedSessionId=" + session, None)])
        clear = write_args("dp200-statistics-clear")
        expect("dp200-statistics-clear posts session only and requires confirmation",
               exercise(clear) == 0 and calls == [
                   ("GET", "/api/v1/state", None),
                   ("POST", "/api/v1/dp200/statistics/clear", {"expectedSessionId": session})])
        rename = write_args("dp200-bluetooth-name-update", "--name", "DP200-X")
        expect("dp200-bluetooth-name-update uses PUT and re-reads name",
               exercise(rename) == 0 and calls == [
                   ("GET", "/api/v1/state", None),
                   ("PUT", "/api/v1/dp200/bluetooth-name",
                    {"expectedSessionId": session, "expectedRevision": rename.revision, "name": "DP200-X"}),
                   ("GET", "/api/v1/dp200/bluetooth-name?expectedSessionId=" + session, None)])
        bad_name = parser.parse_args(["--base-url", base, "--write", "dp200-bluetooth-name-update",
                                      "--session", session, "--revision", uuid.uuid4().hex, "--name", "中文"])
        expect("reject non-ASCII Bluetooth name before requests", exercise(bad_name) == EXIT_USAGE and not calls)
        for write_error, code in [("mismatch", EXIT_CONFIRMATION), ("busy", EXIT_HTTP), ("timeout", EXIT_TRANSPORT)]:
            read = parser.parse_args(["--base-url", base, "dp200-presets", "--session", session])
            expect("fresh preset baseline for select " + write_error, exercise(read) == 0)
            args = write_args("dp200-preset-select", "--index", "3")
            expect("preset select " + write_error + " fails without retry", exercise(args) == code
                   and [m for m, _, _ in calls] == ["GET", "POST"])
        write_error = "name_mismatch"
        read = parser.parse_args(["--base-url", base, "dp200-bluetooth-name", "--session", session])
        expect("fresh name baseline for mismatched readback", exercise(read) == 0)
        bad_rename = write_args("dp200-bluetooth-name-update", "--name", "DP200-Z")
        expect("mismatched Bluetooth name readback fails without retry", exercise(bad_rename) == EXIT_CONFIRMATION
               and [m for m, _, _ in calls] == ["GET", "PUT"])
        write_error = None
        for action in ("dp200-presets", "dp200-bluetooth-name"):
            read = parser.parse_args(["--base-url", base, action, "--session", session])
            expect("fresh baseline after failed writes: " + action, exercise(read) == 0)

        def blocked(name, args):
            expect(name, exercise(args) == EXIT_USAGE and calls == [("GET", "/api/v1/state", None)])

        blocked("manual output blocked during automation", write_args("output", "--on"))
        blocked("manual setpoints blocked during automation",
                write_args("setpoints", "--voltage", "5", "--current", "1"))
        display = write_args("dp200-settings-update", "--volume-level", "1")
        preset = write_args("dp200-preset-update", "--index", "9", "--ocp-milliamps", "501")
        for field, value in [("fault", "OVP"), ("isBusy", True), ("sessionId", uuid.uuid4().hex)]:
            previous = state[field]
            state[field] = value
            blocked(field + " blocks display changes", display)
            blocked(field + " blocks preset changes", preset)
            blocked(field + " blocks preset selection", write_args("dp200-preset-select", "--index", "1"))
            blocked(field + " blocks statistics clear", write_args("dp200-statistics-clear"))
            blocked(field + " blocks Bluetooth rename", write_args("dp200-bluetooth-name-update", "--name", "DP200-Q"))
            state[field] = previous
        state["outputOn"] = True
        blocked("output on blocks preset changes", preset)
        blocked("output on blocks preset selection", write_args("dp200-preset-select", "--index", "1"))
        blocked("output on blocks statistics clear", write_args("dp200-statistics-clear"))
        rename_on = write_args("dp200-bluetooth-name-update", "--name", "DP200-Y")
        expect("Bluetooth rename remains available with output on", exercise(rename_on) == 0
               and calls[1][0] == "PUT")
        for option in ["--reverse-protection-enabled", "--auto-output-enabled", "--panel-locked"]:
            value = "false" if option == "--reverse-protection-enabled" else "true"
            blocked("output on blocks " + option, write_args("dp200-settings-update", option, value))
        state["outputOn"] = False
        for option in ["--auto-output-enabled", "--panel-locked"]:
            mixed = write_args("dp200-settings-update", option, "true", "--volume-level", "1")
            expect(option + " must be isolated", exercise(mixed) == EXIT_USAGE and not calls)

        for active_index in (9, None):
            edit = write_args("dp200-preset-update", "--index", "9", "--set-millivolts", "5000")
            reply = dict(sessionId=session, groups=groups, activeIndex=active_index, revision=edit.revision)
            try:
                _check_dp200(reply, edit.action, edit, snapshot=True)
            except SystemExit as exc:
                expect("reject active or unknown group V/I confirmation", exc.code == EXIT_CONFIRMATION)
            else:
                expect("unsafe group accepted", False)
        active_index = 0

        for write_error, code in [("mismatch", EXIT_CONFIRMATION), ("busy", EXIT_HTTP), ("timeout", EXIT_TRANSPORT),
                                  ("missing operationId", EXIT_CONFIRMATION)]:
            read = parser.parse_args(["--base-url", base, "dp200-presets", "--session", session])
            expect("fresh preset baseline for " + write_error, exercise(read) == 0)
            args = write_args("dp200-preset-update", "--index", "9", "--ocp-milliamps", "501")
            expect(write_error + " fails without retry", exercise(args) == code
                   and [m for m, _, _ in calls] == ["GET", "PUT"])

    print(f"Offline self-test passed: {checks} checks; temporary loopback mock and in-memory fixtures only.")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = make_parser()
    args = parser.parse_args(argv)
    if args.self_test:
        if args.action is not None:
            parser.error("--self-test cannot be combined with an API action")
        return self_test()
    if not args.action:
        parser.error("an action is required (or use --self-test)")
    record = _discover(args.instance, args.base_url)
    args.base_url = f"http://127.0.0.1:{record['port']}"

    def verified_transport(method, path, headers, serialized):
        return _http_request("127.0.0.1", record["port"], record, method, path, headers, serialized)

    return run(args, transport=verified_transport)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("error: interrupted; operation outcome may be unknown; inspect state and do not retry", file=sys.stderr)
        sys.exit(EXIT_TRANSPORT)
    except SystemExit:
        raise
    except Exception as exc:
        # Exception messages may include request or network context: expose only type.
        print(f"error: unexpected failure ({type(exc).__name__})", file=sys.stderr)
        sys.exit(EXIT_HTTP)

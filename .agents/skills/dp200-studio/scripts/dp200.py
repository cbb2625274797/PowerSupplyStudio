#!/usr/bin/env python3
"""Power Supply Studio loopback API helper; Python standard library only."""
from __future__ import annotations

import argparse
import contextlib
import getpass
import http.client
import json
import math
import os
import re
import socket
import sys
import threading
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
DP_READS = {"dp200-settings", "dp200-presets"}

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
    "openapi": ("GET", "/openapi.json"),
    "state": ("GET", "/api/v1/state"),
    "latest": ("GET", "/api/v1/telemetry/latest"),
    "samples": ("GET", "/api/v1/telemetry/samples"),
    "settings": ("GET", "/api/v1/settings"),
    "automation": ("GET", "/api/v1/automation"),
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
    "dp200-settings-update": ("PUT", "/api/v1/dp200/settings"),
    "dp200-preset-update": ("PUT", "/api/v1/dp200/presets"),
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
            or not isinstance(value["sourceKind"], str) or value["sourceKind"] not in {"hardware", "simulation"}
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
    if not isinstance(value, dict) or value.keys() != fields:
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


def make_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Power Supply Studio loopback client; read-only unless --write is specified."
    )
    parser.add_argument("--base-url", default=None,
                        help="actual System-page URL, exactly http://127.0.0.1:<port>")
    parser.add_argument("--write", action="store_true",
                        help="required for every state-changing request")
    parser.add_argument("--self-test", action="store_true",
                        help="run fully offline tests against a temporary mock server")
    sub = parser.add_subparsers(dest="action")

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
        if not 1 <= port <= 65535:
            raise ValueError
    except (ValueError, UnicodeError):
        _die("base URL must be exactly http://127.0.0.1:<port>, without credentials or path")
    return "127.0.0.1", port, f"http://127.0.0.1:{port}"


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
    elif action in {"trigger-arm", "trigger-disarm"}:
        body = {"expectedSessionId": args.session}
    elif action == "trigger-save":
        body = {"captureId": args.capture_id}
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
        if not args.name or len(args.name) > 64:
            _die("preset name must contain 1..64 characters")
        if not (0 <= args.voltage <= 30 and 0 <= args.current <= 10):
            _die("preset setpoints must be in range: voltage 0..30 V, current 0..10 A")
        body = {"name": args.name, "voltage": args.voltage, "current": args.current,
                "enabled": args.enabled == "true"}
    else:
        raise AssertionError(action)
    if "{index}" in template:
        template = template.format(index=args.index)
    return method, body, template + ("?" + urlencode(query) if query else "")


def _request(base_url: str, action: str, args: argparse.Namespace, *, token: str | None = None,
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
        headers["Content-Type"] = "application/json"
        headers["Idempotency-Key"] = "dp200-" + uuid.uuid4().hex
    try:
        if transport is None:
            conn = http.client.HTTPConnection(host, port, timeout=TIMEOUT)
            conn.connect()
            try:
                if conn.sock is not None:
                    conn.sock.settimeout(TIMEOUT)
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
                    return response.status, json.loads(data.decode("utf-8")), ""
                except (ValueError, UnicodeDecodeError):
                    return response.status, None, "response is not valid JSON"
            finally:
                conn.close()
        return transport(method, path, headers, serialized)
    except (OSError, http.client.HTTPException, socket.timeout) as exc:
        _die(f"request failed or timed out ({type(exc).__name__}); operation outcome may be unknown; inspect state and do not retry", EXIT_TRANSPORT)


def _action_preview(action: str, args: argparse.Namespace) -> dict:
    method, body, path = _payload(action, args)
    # Do not include auth headers, key material, or token in previews.
    return {"method": method, "path": path, "body": body}


def _json_dump(value: object) -> None:
    print(json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True))


def _preflight(base_url: str, action: str, args: argparse.Namespace, *, token: str | None,
              transport=None) -> None:
    """Read and validate the current session immediately before session-scoped writes."""
    expected = getattr(args, "session", None)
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
    if action not in DP_WRITES and action not in {"output", "setpoints", "limits", "fault-clear", "preset-apply",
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
    if action in DP_WRITES:
        if (source != "hardware" or state.get("isSimulated") is not False or state.get("isReplaying") is not False
                or state.get("controlSurface") != "dp200-dedicated-edit" or state.get("hasTelemetry") is not True
                or state.get("model") != "DP200" or "fault" not in state or state["fault"] is not None
                or state.get("isBusy") is not False):
            _die("a ready, fault-free DP200 hardware session is required; no write sent")
        patch = _payload(action, args)[1]["patch"]
        if state.get("outputOn") is not False and patch.keys() - {"backlightLevel", "screenOffLevel", "volumeLevel"}:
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
    elif action in {"record-start", "record-stop"}:
        if state.get("hasTelemetry") is not True or source not in {"simulation", "hardware"}:
            _die("recording requires live simulation or hardware telemetry; no write sent")
        if action == "record-start" and state.get("isRecording") is True:
            _die("a recording is already active; no write sent")
        if action == "record-stop" and state.get("isRecording") is not True:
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
    if action not in {"output", "setpoints"}:
        return
    status, observed, detail = _request(base_url, "state", argparse.Namespace(), token=token, transport=transport)
    if status != 200 or detail or not isinstance(observed, dict):
        _die("operation returned confirmed, but follow-up state read failed; outcome needs manual verification; do not retry",
             EXIT_CONFIRMATION)
    if observed.get("sessionId") != args.session:
        _die("follow-up state belongs to a different session; operation confirmation is insufficient; do not retry",
             EXIT_CONFIRMATION)
    if action == "output" and observed.get("outputOn") is not args.enabled:
        _die("follow-up output state does not match request; operation is not confirmed; do not retry",
             EXIT_CONFIRMATION)
    if action == "setpoints" and (observed.get("voltageSetpoint") != args.voltage
                                   or observed.get("currentSetpoint") != args.current):
        _die("follow-up setpoints do not match request; operation is not confirmed; do not retry",
             EXIT_CONFIRMATION)


def _check_dp200(response, action, args, *, snapshot):
    def fail():
        _die("DP200 session, settings or confirmation invalid; inspect device, do not retry", EXIT_CONFIRMATION)

    if not isinstance(response, dict) or response.get("sessionId") != args.session:
        fail()
    if snapshot:
        revision = response.get("revision")
        if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-fA-F]{32}", revision):
            fail()
    else:
        state = response.get("state")
        if (response.get("outcome") != "confirmed" or not isinstance(state, dict)
                or state.get("sessionId") != args.session or state.get("sourceKind") != "hardware"
                or state.get("isConnected") is not True or state.get("isReplaying") is not False):
            fail()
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


def run(args: argparse.Namespace, *, transport=None, token: str | None = None) -> int:
    if not args.base_url:
        _die("--base-url with the current System-page loopback URL is required")
    _strict_base_url(args.base_url)
    if args.action in WRITE_ACTIONS and not args.write:
        _die("this action changes application/device state; add --write after reviewing the request")
    if args.action not in WRITE_ACTIONS and args.write:
        _die("--write applies only to a state-changing action")
    auth = _token() if token is None else token
    if args.action in WRITE_ACTIONS:
        if args.action == "dp200-settings-update" and args.autoOutputEnabled is not None:
            print("Power-on output behavior can energize a load at startup. Separate explicit authorization required.", file=sys.stderr)
        _json_dump({"action": "write request preview", **_action_preview(args.action, args)})
        _preflight(args.base_url, args.action, args, token=auth, transport=transport)
    status, response, detail = _request(args.base_url, args.action, args, token=auth, transport=transport)
    if not 200 <= status < 300:
        code = response.get("code") if isinstance(response, dict) else None
        message = response.get("message") if isinstance(response, dict) else detail
        request_id = response.get("requestId") if isinstance(response, dict) else None
        _json_dump({"httpStatus": status, "code": code, "message": message, "requestId": request_id})
        return EXIT_HTTP
    if detail:
        _die(detail, EXIT_HTTP)
    if args.action in DP_READS or args.action in DP_WRITES:
        if status != 200:
            _die("unexpected DP200 status; inspect device, do not retry", EXIT_CONFIRMATION)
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
        _json_dump(response)
        return 0
    if args.action == "trigger-config":
        try:
            _validate_capture_rules(response)
        except SystemExit:
            raise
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
    _json_dump(response)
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
        if isinstance(response.get("state"), dict):
            state = response["state"]
            if args.action == "output" and state.get("outputOn") is not args.enabled:
                _die("confirmed response state does not match requested output; inspect device, do not retry", EXIT_CONFIRMATION)
            if args.action == "setpoints" and (state.get("sessionId") != args.session
                    or state.get("voltageSetpoint") != args.voltage
                    or state.get("currentSetpoint") != args.current):
                _die("confirmed response state/session does not match requested setpoints; inspect device, do not retry", EXIT_CONFIRMATION)
        _verify_state_readback(args.base_url, args.action, args, token=auth, transport=transport)
    return 0


class _MockHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    token = "A" * 64
    state = {"sessionId": "00000000000000000000000000000001", "sourceKind": "simulation",
             "controlSurface": "simulation-generic", "isConnected": True,
             "isSimulated": True, "isReplaying": False, "canControl": True, "isAutomationRunning": False,
             "hasTelemetry": True, "outputOn": False, "voltageSetpoint": 5.0,
             "currentSetpoint": 1.0, "limits": {"ovp": 31.0, "ocp": 10.5, "opp": 205.0}}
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


def self_test() -> int:
    checks = 0

    def expect(name: str, predicate: bool) -> None:
        nonlocal checks
        checks += 1
        if not predicate:
            raise AssertionError(name)
        print(f"PASS {name}")

    with _mock_server() as (base, mock):
        parser = make_parser()
        state_args = parser.parse_args(["--base-url", base, "state"])
        expect("read state snapshot from temporary mock", run(state_args, token=mock.token) == 0)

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

        bad_token_status, bad_token_body, _ = _request(base, "state", state_args, token="B" * 64)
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
        calls = []
        active_index = 0
        write_error = None

        def offline(method, path, headers, data):
            body = json.loads(data) if data else None
            calls.append((method, path, body))
            if path == "/api/v1/state":
                return 200, state, ""
            resource = path.split("?")[0]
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
            state[field] = previous
        state["outputOn"] = True
        blocked("output on blocks preset changes", preset)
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

        for write_error, code in [("mismatch", EXIT_CONFIRMATION), ("busy", EXIT_HTTP), ("timeout", EXIT_TRANSPORT)]:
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
    if not args.base_url:
        parser.error("--base-url with the current System-page loopback URL is required")
    return run(args)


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

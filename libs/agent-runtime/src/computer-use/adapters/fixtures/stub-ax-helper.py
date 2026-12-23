#!/usr/bin/env python3
"""
Test-only stand-in for ax-helper.py. Implements the same newline-delimited
JSON protocol WITHOUT importing pyobjc or touching AXUIElement, so
native-macos.spec.ts can exercise the IPC plumbing (framing, cold/warm,
error mapping, dispose) on any machine, including one without Accessibility
permission granted. Never used from production code.

Behaviour, keyed off the requested `app` name (capture, `cmd` absent/"capture"):
  "perm-denied"  -> {"error": "no_permission"}
  "not-running"  -> {"error": "no_process"}
  "no-window"    -> {"error": "no_window"}
  "garbage-line" -> emits one unparsable line first, then a valid response
  "never-answers" -> reads the request and writes nothing, so the adapter's
                     timeout is the only way the call can end
  anything else  -> a small fixed two-node tree, echoing the app name

Behaviour for `cmd: "perform"` (BAR-2026-09-22-computer-use-stage-2-act.md
item a), keyed off `req["target"]["name"]` --- this stub never touches
AXUIElement, so it cannot re-resolve anything for real; it only proves the
IPC framing/error-mapping native-macos.ts's `perform()` depends on:
  app == "perm-denied"        -> {"error": "no_permission"}
  target.name == "missing"    -> {"error": "stale"}          (zero re-resolution matches)
  target.name == "duplicate"  -> {"error": "ambiguous"}      (more than one match)
  target.name == "explodes"   -> {"error": "perform_exception", "detail": "..."}
  anything else               -> {"ok": true}
"""
import json
import sys


def handle_capture(req):
    app = req.get("app")
    if app == "perm-denied":
        return {"ok": False, "error": "no_permission"}
    if app == "not-running":
        return {"ok": False, "error": "no_process"}
    if app == "no-window":
        return {"ok": False, "error": "no_window"}
    return {
        "ok": True,
        "window": f"{app} window",
        "root": {
            "role": "AXWindow",
            "name": app,
            "children": [{"role": "AXButton", "name": "OK", "enabled": True}],
        },
        "walkMs": 1.5,
    }


def handle_perform(req):
    app = req.get("app")
    if app == "perm-denied":
        return {"ok": False, "error": "no_permission"}
    target = req.get("target") or {}
    name = target.get("name")
    if name == "missing":
        return {"ok": False, "error": "stale", "detail": "target element not found at perform time --- re-resolution failed"}
    if name == "duplicate":
        return {"ok": False, "error": "ambiguous", "detail": "2 elements matched the target identity at perform time"}
    if name == "explodes":
        return {"ok": False, "error": "perform_exception", "detail": "stub-induced failure"}
    return {"ok": True}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        req_id = req.get("id")
        app = req.get("app")

        if app == "never-answers":
            continue

        if app == "garbage-line":
            sys.stdout.write("{not valid json\n")
            sys.stdout.flush()

        cmd = req.get("cmd", "capture")
        result = handle_perform(req) if cmd == "perform" else handle_capture(req)

        result["id"] = req_id
        sys.stdout.write(json.dumps(result) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()

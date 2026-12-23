#!/usr/bin/env python3
"""
Runs the REAL `ax-helper.py` protocol loop (`main()`) against a FAKE
accessibility tree --- unlike `stub-ax-helper.py`, which re-implements the
protocol and never runs the helper's walk, redaction or re-resolution code.

The fake replaces only the two pyobjc modules the helper imports:
`ApplicationServices` (attribute reads, press, set-value) and `AppKit`
(`NSWorkspace` for the pid lookup). Everything between them --- `_walk`,
`_find_target`, `ax_redact`, the JSON written to stdout --- is the production
code. No pyobjc and no Accessibility permission are needed.

Configured by environment:
  FAKE_AX_TREE_FILE  JSON file: the window element, as nested dicts keyed by
                     AX attribute name (`AXRole`, `AXTitle`, `AXValue`,
                     `AXChildren`, ...), each with an `id` for the log.
  FAKE_AX_LOG_FILE   optional; one JSON line per attribute read, press and
                     set-value. Set-value logs the attribute, NEVER the value.
  FAKE_AX_APP        the application name the fake reports (default FakeApp).
"""
import importlib.util
import json
import os
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER_PATH = os.path.join(os.path.dirname(HERE), "ax-helper.py")

with open(os.environ["FAKE_AX_TREE_FILE"], encoding="utf-8") as handle:
    TREE = json.load(handle)
LOG_PATH = os.environ.get("FAKE_AX_LOG_FILE")
APP_NAME = os.environ.get("FAKE_AX_APP", "FakeApp")
APP_ELEMENT = {"id": "app", "AXWindows": [TREE]}


def _log(event):
    if LOG_PATH:
        with open(LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(event) + "\n")


def _copy_attr(el, name, _unused):
    if isinstance(el, dict):
        _log({"read": [el.get("id"), name]})
        if name in el:
            return (0, el[name])
    return (-25205, None)  # kAXErrorAttributeUnsupported


def _perform(el, action):
    _log({"perform": [el.get("id"), action]})
    return 0


def _set_attr(el, attr, _value):
    _log({"set": [el.get("id"), attr]})
    return 0


fake_as = types.ModuleType("ApplicationServices")
fake_as.AXUIElementCopyAttributeValue = _copy_attr
fake_as.AXIsProcessTrusted = lambda: True
fake_as.AXUIElementCreateApplication = lambda pid: APP_ELEMENT
fake_as.AXUIElementPerformAction = _perform
fake_as.AXUIElementSetAttributeValue = _set_attr


class _RunningApp:
    def localizedName(self):
        return APP_NAME

    def processIdentifier(self):
        return 4242


class _Workspace:
    def runningApplications(self):
        return [_RunningApp()]


class _NSWorkspace:
    @staticmethod
    def sharedWorkspace():
        return _Workspace()


fake_appkit = types.ModuleType("AppKit")
fake_appkit.NSWorkspace = _NSWorkspace

sys.modules["ApplicationServices"] = fake_as
sys.modules["AppKit"] = fake_appkit

spec = importlib.util.spec_from_file_location("ax_helper", HELPER_PATH)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
helper.main()

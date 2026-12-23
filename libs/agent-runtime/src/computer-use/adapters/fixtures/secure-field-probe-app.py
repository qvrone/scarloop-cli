#!/usr/bin/env python3
"""
A throwaway, INVISIBLE AppKit window holding planted values, for
`live-redaction-probe.ts` --- the only way to exercise redaction against the
REAL macOS accessibility API without touching any of the user's applications.

  - alpha 0 and click-through, so nothing is visible and no click can land on it;
  - accessory activation policy: no Dock icon, never activated, never takes focus;
  - quits when its stdin closes (the prover exiting) or after 60 s, whichever
    comes first.

argv[1] is a JSON object of planted values. They are placed in the fields and
never printed; the one line this writes to stdout carries only the pid and
the name the system reports for this process.
"""
import json
import os
import sys
import threading

from AppKit import (
    NSApplication,
    NSApplicationActivationPolicyAccessory,
    NSBackingStoreBuffered,
    NSMakeRect,
    NSRunningApplication,
    NSSecureTextField,
    NSTextField,
    NSWindow,
    NSWindowStyleMaskTitled,
)
from Foundation import NSProcessInfo
from PyObjCTools import AppHelper

TITLE = "ScarloopRedactionProbe"
planted = json.loads(sys.argv[1])

NSProcessInfo.processInfo().setProcessName_(TITLE)
app = NSApplication.sharedApplication()
app.setActivationPolicy_(NSApplicationActivationPolicyAccessory)

window = NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
    NSMakeRect(40, 40, 460, 280), NSWindowStyleMaskTitled, NSBackingStoreBuffered, False
)
window.setTitle_(TITLE)
window.setAlphaValue_(0.0)
window.setIgnoresMouseEvents_(True)
content = window.contentView()


def field(cls, y, value, accessibility_label=None, placeholder=None):
    f = cls.alloc().initWithFrame_(NSMakeRect(20, y, 400, 24))
    f.setStringValue_(value)
    if accessibility_label:
        f.setAccessibilityLabel_(accessibility_label)
    if placeholder:
        f.setPlaceholderString_(placeholder)
    content.addSubview_(f)
    return f


# A real secure field (macOS: AXTextField + subrole AXSecureTextField).
field(NSSecureTextField, 230, planted["secure"], accessibility_label="Account password")
# A PLAIN field whose only secret-like cue is its placeholder.
field(NSTextField, 190, planted["byPlaceholder"], placeholder="Password")
# A PLAIN field titled by a separate label element (AXTitleUIElement).
label = NSTextField.labelWithString_("PIN")
label.setFrame_(NSMakeRect(20, 150, 60, 24))
content.addSubview_(label)
by_label = field(NSTextField, 120, planted["byLabel"])
by_label.setAccessibilityTitleUIElement_(label)
# A note-like field with a credential pasted mid-text.
field(NSTextField, 80, f"prod key {planted['apiKey']} rotate monthly", accessibility_label="Notes")
# A control: ordinary content that must survive.
field(NSTextField, 40, "Priya Nair", accessibility_label="Patient")

window.orderFrontRegardless()

sys.stdout.write(json.dumps({
    "ready": True,
    "pid": os.getpid(),
    "localizedName": NSRunningApplication.currentApplication().localizedName(),
}) + "\n")
sys.stdout.flush()


def quit_when_stdin_closes():
    sys.stdin.read()
    AppHelper.callAfter(app.terminate_, None)


threading.Thread(target=quit_when_stdin_closes, daemon=True).start()
AppHelper.callLater(60, app.terminate_, None)
app.run()

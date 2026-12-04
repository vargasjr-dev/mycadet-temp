---
name: computer-use
description: Control a connected desktop, and point at things on the screen the user is sharing with the call
compatibility: "Designed for Cadet personal assistants"
metadata:
  emoji: "🖥️"
  cadet:
    display-name: "Computer Use"
    category: "system"
    activation-hints:
      - "User asks the assistant to click, type, or interact with the desktop GUI directly"
      - "User wants control of a desktop app with no CLI or API alternative (games, design tools, visual workflows)"
      - "User wants screenshots or visual inspection of what is currently on screen"
      - "User asks where a control is, or to be walked through doing something themselves, in an app they share"
      - "User wants to be shown, not have it done for them"
      - "The answer is a place on the user's screen"
    avoid-when:
      - "Task can be done via a more specific skill (gmail, calendar, contacts, terminal-sessions) or a CLI / API call"
---

This skill provides the computer_use_* action tools for controlling a
connected desktop, plus `screen_point_at` / `screen_clear_marks` for pointing
at a shared screen. CU tools run through the main agent loop via HostCuProxy.

The skill is internally preactivated for conversations with a connected desktop client.

Tools in this skill are proxy tools. Execution is forwarded to a connected
desktop client or handled by the assistant's virtual desktop.

## Observations

Every computer-use step returns the accessibility tree. Every action also
returns a screenshot taken after it ran (one at the end of a
`computer_use_sequence`), so check it to see what your action did. An
observation comes with a screenshot on a desktop's first look, when it is
window-scoped, or when you pass `include_screenshot: true`. Ask for one whenever
the tree is not enough to act on: a canvas, a game, a custom-drawn view, few or
unlabeled controls, or a layout question.

The tree is walked to a limited depth to keep steps fast, and says when it was
cut off. If the element you need is not in it, call `computer_use_observe` with
`full_tree: true`.

## Coordinates and live editing

Prefer element IDs from the latest observation. Click, scroll and drag
coordinates are **screen points**, not screenshot pixels. For a desktop
screenshot, use the per-axis conversion in its observation metadata. If you
crop or resize the image, map back to the original screenshot first. Observe
again after the layout changes; an older image is not a current target.

During live editing, use the app's zoom and track-height controls, then inspect
the fresh screenshot. Avoid installing image libraries or repeatedly cropping
and measuring screenshot pixels just to locate a UI control or waveform.
Reserve scripted image or media analysis for tasks that actually require it.
If an action does not produce the expected visible result, check focus and the
coordinate mapping before repeating it.

Waveform pixels do not reveal spoken words. If an edit depends on audio you
cannot hear or a boundary you cannot see, ask for a timestamp, a user-positioned
playhead, or the source media. Do not guess the cut point or claim an edit
succeeded without observing its result.

## Scripting apps (macOS)

Reach for `computer_use_run_applescript` first when an app can be driven by
script. It does not take the cursor.

**Try the app's own scripting dictionary before anything else.** Ask it for the
state you want, not for the clicks that would produce that state. Finder, Mail,
Music, Notes, Safari, Terminal and many third-party apps have one, and where
there is a dictionary the whole task is usually a sentence with no window to
open, no tree to read and nothing to click:

```applescript
tell application "Finder"
  set target of front window to desktop
  set current view of front window to list view
  set sort column of list view options of front window to name column
end tell
```

**System Events menu clicking is the fallback**, for apps with no dictionary
entry for what you need: `click menu item "Split Clip" of menu "Modify" of menu
bar 1` inside `tell application "System Events" to tell process "iMovie"`. It is
UI automation in a script's clothes: it still depends on the menu sitting where
you expect and on the app being frontmost. A menu item that needs a selection or
a playhead position does nothing when that context is missing, so set it up
first, and read `enabled of menu item` when unsure.

Click and type for everything a script cannot reach. `host_bash` is for shell
commands, not for driving apps.

## Typing is not sending

Pressing enter in a chat, email or form usually sends or submits it, and that
cannot be taken back. Send only when the user asked you to send, post or
submit. When they asked you to type, write or draft something, type it and stop
before pressing enter; tell them it is ready to send.

## Batching known steps (macOS)

When you already know the next few actions and none depends on seeing the
result of the one before, send them as one `computer_use_sequence` call, for
example opening a new window, typing a URL and pressing enter. Act one step at
a time whenever the next action depends on what the screen shows.

## Window-scoped observation (macOS)

`computer_use_observe` accepts optional `capture_window_id`, a native macOS
CGWindowID (not a browser tab ID or accessibility element ID). Obtain the ID
from a current native window inventory before using it; never guess one.
The native helper captures that window and its accessibility tree without
including secondary windows, even when another app covers the selected window.
A missing window must not be replaced with a desktop capture.

This is a **single observation**, not a session-wide privacy boundary: normal
click/type/scroll and other action tools still observe the whole desktop. Do not promise app-only capture for a whole control session.
The desktop must explicitly advertise `host_cu_window_capture` support on its
connection; the daemon rejects older or unsupported clients before requesting
any capture. Other desktop platforms reject this option.

The screenshot is window-relative, while action coordinates are screen points;
do not scale it using full-display dimensions. Prefer accessibility element IDs
and ensure the intended window is focused before a later action. Window-scoped
observation does not focus the window or confine subsequent input to that app.

## Pointing at the user's screen

`computer_use_point_at` draws a mark on the surface the user is sharing with
the call; `computer_use_clear_marks` takes marks down. Nothing here clicks,
types or drives anything — the marks point while you talk, for someone who
wants to learn where a control is rather than have it operated for them.
Marks require a screen share; with nothing shared, ask them to share first.

- **Prefer an arrow by name**: `{"target": "color balance", "caption": "Click
  Share"}`. Use the control's own label as written. A failed lookup returns
  accessibility names that may differ from visible labels; retry with a
  returned name only when it identifies the intended control, and never
  invent internal names like `ToolbarExportControl`.
- **Draw a ring with bounds** when names cannot identify it: a region, a ring
  request, or a failed or ambiguous lookup. Bounds are fractions of the
  shared surface (`0`–`1`), the box of the thing itself, measured from the
  frame you were last shown — get a fresh view first if anything has moved;
  marks measured before a share move are refused.
- **One mark at a time**: point, talk, point at the next step. Captions are
  imperatives of at most 80 characters ("Click Share") — say the rest out
  loud, since a mark with no words is a riddle.
- **Clear when stale**: call `computer_use_clear_marks` when the step is done
  or the conversation moves on; marks also come down on their own when the
  share ends or moves.

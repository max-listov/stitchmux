# A screen that nobody sees

The checks and the pictures of a macOS app need windows that are really shown. This is how such a window is
opened on a Mac somebody is working at: it never appears in front of them, takes neither their
keyboard nor their pointer, and still looks exactly as it would on their desk.

## Why a window has to be shown

Glass is not drawn by the app. The window server makes it from what lies behind the window, together with
the shadow; the accent color belongs to an active window. A picture taken past the window server has none
of it, and shows an app that never looks like that:

| Way to take the picture | What is wrong with it |
|---|---|
| `cacheDisplay(in:to:)`, `ImageRenderer`, `layer.render(in:)` | No glass and no shadow. A color put under the view to hide this is a color the app does not have. |
| A window at `-20000, -20000` | It is on no display, so there is nothing behind it to make glass from. |
| `WKWebView.takeSnapshot`, a screenshot through WebDriver | Only the page. A material the app keeps under a transparent page, a sidebar for one, is an empty hole. |
| `screencapture -l <window>` | The window alone, cut out of what is around it. |
| A window on the main screen | Right to look at, but it covers the work of a person and may take their keyboard. |
| A window on the hidden screen, `screencapture -R` over it and its backdrop | Nothing: this is what the window server shows. |

## The parts

| File | Task |
|---|---|
| `scripts/hidden-screen/host.m` | Holds a virtual display while its input stays open |
| `scripts/hidden-screen/focus.m` | Loaded into the program: keeps the keyboard with the person, ends the program when the display goes |
| `scripts/hidden-screen/index.ts` | Compiles both and runs a program beside the display |
| `macos/StitchMuxDesktop/Hidden/HiddenScreen.swift` | In the program: finds the display, keeps every window on it |
| `macos/StitchMuxDesktop/Hidden/Stage.swift` | In the program: a backdrop, live windows over it, the picture |
| `macos/StitchMuxDesktop/Hidden/Backdrop.swift` | Something with color for the glass to stand on |

None of them knows anything of StitchMux. They need the command line tools of Xcode, nothing else.

## Using it

```sh
bun scripts/hidden-screen/index.ts <program> [arguments]
```

The program is compiled with the files of `Hidden/` and gets three variables: `HIDDEN_SCREEN`, the number of
the display, `HIDDEN_SCREEN_HELPER`, the process that holds it, and `DYLD_INSERT_LIBRARIES`. A script in TypeScript calls `withHiddenScreen(folder, use)` instead.

```swift
@main enum Pictures {
  @MainActor static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    HiddenScreen.guardWindows()                  // before the first window
    Task { @MainActor in
      do { try await take() } catch {
        FileHandle.standardError.write(Data("\(error)\n".utf8))
        exit(1)
      }
      exit(0)
    }
    app.run()
  }

  @MainActor static func take() async throws {
    let stage = try Stage(NSSize(width: 460, height: 900))
    stage.place(PanelView(), at: CGPoint(x: 40, y: 32), shadow: true)
    try await stage.photograph(file)             // PNG, two pixels to a point
    stage.clear()
  }
}
```

`main` is not `async`: windows need `app.run()`, and an `async` one was seen to end with 0 before its first
picture. Count the files after a run.

A window the app makes itself goes on the stage as well: `stage.place(window, at:size:)`. The appearance is
chosen with `NSApp.appearance`, for the backdrop too. For a view the program does not photograph,
`HiddenScreen.show(window)` is enough. A program that presses something in it waits for
`window.occlusionState.contains(.visible)` first: on macOS 26 a press in the same moment the window is shown is lost.

An app that is started on its own, a build of Tauri for one, has no `Stage`. Hold the screen with
`withHiddenScreen(folder, use)` and hand the app `HIDDEN_SCREEN` and `HIDDEN_SCREEN_HELPER`; the rest is up to its
developer build:

- It puts its window on the display with that number before the window is shown, and refuses to start without it.
- It watches the process `HIDDEN_SCREEN_HELPER` and hides its windows at once when that ends, before macOS
  moves them to the main screen. This makes it short and does not rule it out: a Tauri app that looked every ten
  milliseconds still had its window there for a moment when the run was killed.
- `-[NSWindow _setForceMainAppearance:]`, private as well, gives a window its colored buttons and the active
  material while the app stays inactive. It was seen to work in a Tauri app, where
  `_setForceActiveControls:` and `_setHasActiveAppearance:` did nothing.

Swift names an object file after its source, and the disk of a Mac does not tell `backdrop` from `Backdrop`: a
file of yours called like one of `Hidden/` ends the build with `Undefined symbols: _main`.

A program that ships is never started this way: `CGVirtualDisplay`, the functions in `focus.m` and the event in
`Stage` are private to macOS. A hardened app ignores `DYLD_INSERT_LIBRARIES`, so the program is a build for
developers. On a CI nobody sits at the machine: `HIDDEN_SCREEN=none` uses its own screen. A Mac of GitHub starts with one
of 1024 points, and macOS makes a window narrower that is wider than its screen, so `guardWindows` gives such a
screen its largest mode for as long as the program runs.

## What keeps the person's Mac theirs

- **No window in front of them.** `guardWindows` looks at the frame of every window before it is shown and
  after every turn of the run loop. Any part of it on another display ends the program with the name
  of the window. There is no way back to the main screen: without the display the program does not start.
- **Their keyboard.** A menu, a popover and `activate` ask the window server for the focus. `focus.m` answers in its
  place that it was granted, so AppKit does not ask again. Without it an open popover takes the letters
  a person is typing, and `guardWindows` refuses to start.
- **An active look all the same.** `Stage` tells the program alone that it is the active one, so controls have the accent
  color.
- **Their pointer.** The display touches the real ones at one corner, and a pointer pushed into that very corner
  crosses there. `host.m` is told of every move and puts it back to the nearest point of a real screen at once.
- **Their displays.** The helper leaves with a reason if the main display changed or another one moved.
- **The windows of others stay where they are.** Each time a display comes or goes macOS brings the windows that stand beyond
  the edge of all displays to the main one, and a browser started without a face (WebKit of Playwright) keeps its window
  there. One came over the work of a person that way. So the helper adds the display, and takes it away, only while no other
  program shows a window there, on any desktop. It names the program it waits for; after ten minutes it refuses to
  start, or leaves all the same. A monitor that the person plugs in does the same to such a window, and nothing here can help that:
  a window kept out of sight has to be transparent as well.
- **Nothing left behind.** The display is there while the input of the helper is open, and a killed run closes it.
  macOS takes the display away a third of a second after the helper or later, and would then move the windows to the
  main screen. `focus.m` waits for the end of the helper and ends the program at once, so no window gets there.

## Monitors that come and go

When a monitor is plugged in or unplugged macOS lays all displays out anew, side by side, and does not know
that this one stood in a corner. A person does this several times a day, so every part expects it:

- `host.m` looks at the layout ten times a second and goes back to a free corner. macOS reports a new layout
  only to a program that takes its events, which is why the helper is an application without a face: to any other,
  `CGDisplayBounds` goes on answering with the place it asked for itself.
- `HiddenScreen` finds the display anew at each use and moves the open windows along, each to its place on it.
- `Stage` takes a picture again if the display moved meanwhile or the picture is not of the whole scene.

## Desktops and full screen programs

A person goes from one desktop to another while a run is on. The windows stand on all desktops, so they stay where
they are, on the display that nobody sees. For the second the desktops slide, the Dock draws the picture of them over every
display, this one too, and moves the windows of the scene along with it. `Stage` sees the Dock over the scene, or that the desktop
changed while the picture was taken, and takes it again. It goes on for a minute; then the run fails with the
reason, and no picture is left behind.

Tried with a person at the Mac: more than twenty changes, among them to programs in full screen, and Mission Control
held open. No window came to their display. The glass may come out a shade different after such a change, by up to
5 of 255, too little to see; everything around it is the same to the pixel.

## When the screens sleep

macOS draws nothing while every screen of the Mac sleeps, the hidden one included: an animation stands, and no
window counts as seen. A run then says nothing of the program, ten checks of this app failed that way. So the
helper leaves with exit code 3 when all of them sleep, before the run or in the middle of it, and
`withHiddenScreen` throws `ScreensAsleep`. It does not wake a screen: that lights a room where somebody may be
asleep. While a run is on it asks macOS not to put them to sleep for want of a person.

The gate then says that the app was compiled and not run. The CI runs the checks on a Mac of its own, and a
release does not go without them.

## One run at a time

A Mac has one hidden screen, and a second run waits for the first: it says so and begins by itself. For a second
display macOS lays out all of them anew, and in that moment the windows on the first were seen on the main screen,
at the place they had on their own. The helper holds a lock on a file of the user, so it is free again however the run
ends, and the next one starts when the display of the last is gone.

The one trace a person could notice: for up to half a second after the display appears or macOS has moved it, it lies along
an edge, and a pointer pushed over that edge at that moment goes there until it is put back.

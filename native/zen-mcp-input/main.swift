// zen-mcp-input: opt-in OS-level input for Zen.
//   zen-mcp-input scroll --x --y --dpr --ticks-json <ticks> --expect-bundle [--restore-pid <pid>] [--keep-cursor]
//   zen-mcp-input cursor --x --y --dpr (cursor in destination CSS coordinates)
//   zen-mcp-input move --path-json <waypoints> --dpr --expect-bundle [--restore-pid <pid>] [--keep-cursor]
//
// The opt-in `trusted: true` path of click / click_by_uid / select_option runs this. Every
// other zen-mcp input is synthetic; see docs/limitations.md § Trusted input.
//
//   zen-mcp-input front
//       -> {"bundleId":..., "pid":..., "locked":bool} of the frontmost app; locked is the
//          session's screen lock, under which no app can be brought in front of loginwindow;
//          screenRecording is whether `capture` would be allowed to read the screen
//   zen-mcp-input click --x <css px> --y <css px> --dpr <devicePixelRatio>
//                       --expect-bundle <bundle id> [--restore-pid <pid>]
//   zen-mcp-input key --key <name> [--mods cmd,shift,alt,ctrl]
//                     --expect-bundle <bundle id> [--restore-pid <pid>]
//       -> {"ok":true,...} or {"ok":false,"reason":...}; exit 0 either way, 2 on bad usage
//   zen-mcp-input capture --x --y --w --h <css px> --dpr <dpr> --out <png> --expect-bundle <id>
//       -> {"ok":true,"lines":[{"text","top","left"}]}: a screen capture of that region (the
//          browser's own popups, such as the saved-login dropdown, are not in any tab capture)
//          plus Vision OCR lines, top/left as 0..1 fractions of the image. Runs as the calling
//          process's child, so Screen Recording is whatever the caller already has.
//   zen-mcp-input restore --pid <pid>
//       -> {"ok":true,"restoredFocus":bool}: re-activate the app that was in front before a
//          multi-step trusted sequence (use_saved_login) brought Zen forward.
//
// x/y are the page's screen coordinates in CSS px (mozInnerScreenX + clientX). macOS events
// are in points: points = css * dpr / backingScale of the screen the point is on.
//
// Safety, checked immediately before posting, refusing on any miss:
//   - the frontmost app is --expect-bundle
//   - the topmost on-screen window under the point belongs to that app
// Unless --keep-cursor is set, the cursor is put back afterwards, and --restore-pid re-activates the app
// that was in front before zen-mcp brought Zen forward.
//
// Accessibility: TCC attributes an event poster to its "responsible" process, which for a
// child of node would be node (or the terminal). The helper re-spawns itself with
// responsibility disclaimed, so the grant is to THIS binary and nothing broader.

import AppKit
import ApplicationServices
import Foundation
import Vision

func emit(_ obj: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func refuse(_ reason: String, _ extra: [String: Any] = [:]) -> Never {
    var o: [String: Any] = ["ok": false, "reason": reason]
    for (k, v) in extra { o[k] = v }
    emit(o)
    exit(0)
}

// MARK: responsibility disclaim (posix_spawnattr private SPI, exported by libsystem)

@_silgen_name("responsibility_spawnattrs_setdisclaim")
func responsibility_spawnattrs_setdisclaim(_ attrs: UnsafeMutablePointer<posix_spawnattr_t?>, _ disclaim: Int32) -> Int32

func respawnDisclaimed() -> Never {
    var attr: posix_spawnattr_t? = nil
    posix_spawnattr_init(&attr)
    _ = responsibility_spawnattrs_setdisclaim(&attr, 1)
    let path = CommandLine.arguments[0]
    var env = ProcessInfo.processInfo.environment
    env["ZEN_MCP_INPUT_DISCLAIMED"] = "1"
    let argv: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) } + [nil]
    let envp: [UnsafeMutablePointer<CChar>?] = env.map { strdup("\($0.key)=\($0.value)") } + [nil]
    var pid: pid_t = 0
    let rc = posix_spawn(&pid, path, nil, &attr, argv, envp)
    if rc != 0 { refuse("spawn failed: \(rc)") }
    var status: Int32 = 0
    waitpid(pid, &status, 0)
    exit((status >> 8) & 0xff)
}

// MARK: args

var args: [String: String] = [:]
let argv = Array(CommandLine.arguments.dropFirst())
guard let command = argv.first else {
    FileHandle.standardError.write("usage: zen-mcp-input front | click --x --y --dpr --expect-bundle [--restore-pid]\n".data(using: .utf8)!)
    exit(2)
}
var i = 1
while i < argv.count {
    let k = argv[i]
    if k == "--keep-cursor" { args["keep-cursor"] = "1"; i += 1; continue }
    if k.hasPrefix("--"), i + 1 < argv.count { args[String(k.dropFirst(2))] = argv[i + 1]; i += 2 } else { i += 1 }
}

func frontmost() -> NSRunningApplication? { NSWorkspace.shared.frontmostApplication }

// A locked screen puts loginwindow's shield over every app: activation does nothing, Zen's
// windows are not on screen, and a posted event would land on the lock screen. Measured on
// the Mac mini 2026-11-13: every trusted click was refused as "window not focused" while
// CGSSessionScreenIsLocked was 1, which sent agents hunting for a focus bug.
func screenLocked() -> Bool {
    guard let s = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    // The key is absent when unlocked, and a CFBoolean/NSNumber when locked.
    return (s["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue ?? false
}

func displayBounds(_ screen: NSScreen) -> CGRect {
    let frame = screen.frame
    return CGRect(x: frame.minX, y: (NSScreen.screens.first?.frame.height ?? 0) - frame.maxY,
                  width: frame.width, height: frame.height)
}

if command == "front" {
    let app = frontmost()
    let idle = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: CGEventType(rawValue: ~0)!)
    var state: [String: Any] = ["bundleId": app?.bundleIdentifier ?? "", "pid": Int(app?.processIdentifier ?? 0),
                                "locked": screenLocked(), "idleSeconds": idle,
                                "screenRecording": CGPreflightScreenCaptureAccess()]
    if let loc = CGEvent(source: nil)?.location {
        let screen = NSScreen.screens.first { displayBounds($0).contains(loc) }
        state["cursor"] = ["x": loc.x, "y": loc.y]
        state["cursorScale"] = Double(screen?.backingScaleFactor ?? 1)
    }
    emit(state)
    exit(0)
}

// CSS px (screen) -> points, on the screen that contains the point. Same rule as click.
func cssToPoints(_ x: Double, _ y: Double, _ dpr: Double) -> (CGPoint, Double)? {
    for screen in NSScreen.screens {
        let s = Double(screen.backingScaleFactor)
        let p = CGPoint(x: x * dpr / s, y: y * dpr / s)
        if displayBounds(screen).contains(p) { return (p, s) }
    }
    return nil
}

if command == "restore" {
    guard let rp = args["pid"], let pid = Int32(rp), pid > 0, let app = NSRunningApplication(processIdentifier: pid) else {
        emit(["ok": true, "restoredFocus": false]); exit(0)
    }
    emit(["ok": true, "restoredFocus": app.activate()])
    exit(0)
}

if command == "capture" {
    if screenLocked() { refuse("screen_locked") }
    // Without the permission screencapture fails with "could not create image from rect", which
    // reads like a bad region. Say what it is.
    if !CGPreflightScreenCaptureAccess() { refuse("screen_recording_not_granted") }
    guard let xs = args["x"], let ys = args["y"], let ws = args["w"], let hs = args["h"],
          let x = Double(xs), let y = Double(ys), let w = Double(ws), let h = Double(hs),
          let dpr = Double(args["dpr"] ?? ""), dpr > 0, let out = args["out"], let expect = args["expect-bundle"] else {
        FileHandle.standardError.write("capture needs --x --y --w --h --dpr --out --expect-bundle\n".data(using: .utf8)!)
        exit(2)
    }
    // The browser's popups close when it loses focus, so a capture with another app in front
    // would show nothing useful.
    guard let front = frontmost(), front.bundleIdentifier == expect else {
        refuse("wrong_frontmost_app", ["frontmost": frontmost()?.bundleIdentifier ?? ""])
    }
    guard let (origin, scale) = cssToPoints(x, y, dpr) else { refuse("point_offscreen", ["x": x, "y": y]) }
    let pw = w * dpr / scale, ph = h * dpr / scale
    let region = "\(Int(origin.x)),\(Int(origin.y)),\(Int(pw.rounded())),\(Int(ph.rounded()))"
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = ["-x", "-t", "png", "-R", region, out]
    do { try proc.run() } catch { refuse("screencapture_failed", ["error": "\(error)"]) }
    proc.waitUntilExit()
    guard proc.terminationStatus == 0, let img = NSImage(contentsOfFile: out),
          let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        refuse("screencapture_failed", ["status": Int(proc.terminationStatus)])
    }
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = false
    var lines: [[String: Any]] = []
    do {
        try VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
        for o in req.results ?? [] {
            guard let t = o.topCandidates(1).first else { continue }
            let b = o.boundingBox // normalized, bottom-left origin
            lines.append(["text": t.string, "top": Double(1 - b.maxY), "left": Double(b.minX)])
        }
    } catch {
        refuse("ocr_failed", ["error": "\(error)"])
    }
    emit(["ok": true, "region": region, "lines": lines])
    exit(0)
}

if command == "cursor" {
    guard let x = Double(args["x"] ?? ""), let y = Double(args["y"] ?? ""),
          let dpr = Double(args["dpr"] ?? ""), dpr > 0,
          let (_, scale) = cssToPoints(x, y, dpr), let cursor = CGEvent(source: nil)?.location
    else { refuse("point_offscreen") }
    emit(["ok": true, "x": cursor.x * scale / dpr, "y": cursor.y * scale / dpr])
    exit(0)
}

guard command == "scroll" || command == "type" || command == "click" || command == "key" || command == "move", let expect = args["expect-bundle"] else {
    FileHandle.standardError.write("unknown command, or --expect-bundle missing\n".data(using: .utf8)!)
    exit(2)
}

if screenLocked() { refuse("screen_locked") }

if ProcessInfo.processInfo.environment["ZEN_MCP_INPUT_DISCLAIMED"] != "1" { respawnDisclaimed() }

if !AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary) {
    refuse("accessibility_not_granted", [
        "hint": "Grant Accessibility to \(CommandLine.arguments[0]) in System Settings > Privacy & Security > Accessibility, then retry.",
    ])
}

func handBackFocus(from front: NSRunningApplication) -> Bool {
    guard let rp = args["restore-pid"], let pid = Int32(rp), pid > 0, pid != front.processIdentifier,
          let app = NSRunningApplication(processIdentifier: pid) else { return false }
    usleep(150_000)
    return app.activate()
}

let chars: [Character: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11,
    "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21,
    "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31,
    "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
    ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50,
]

// --actions-json - reads stdin so typed text never needs to appear in argv.
if command == "type" {
    struct Action: Decodable {
        let kind: String
        let ch: String?
        let delayMs: Int
    }
    guard let raw = args["actions-json"], expect == "app.zen-browser.zen" else { refuse("invalid_arguments") }
    let data = raw == "-" ? FileHandle.standardInput.readDataToEndOfFile() : Data(raw.utf8)
    guard let actions = try? JSONDecoder().decode([Action].self, from: data),
          actions.allSatisfy({ $0.delayMs >= 0 && ($0.kind == "backspace" ||
            ($0.kind == "char" && $0.ch?.unicodeScalars.count == 1)) }) else { refuse("invalid_actions") }
    guard let front = frontmost(), front.bundleIdentifier == expect else { refuse("wrong_frontmost_app") }
    let source = CGEventSource(stateID: .hidSystemState)
    let shifted = Dictionary(uniqueKeysWithValues: zip("~!@#$%^&*()_+{}|:\"<>?", "`1234567890-=[]\\;',./"))
    func checkFocus() {
        guard !screenLocked(), frontmost()?.processIdentifier == front.processIdentifier else { refuse("focus_lost") }
    }
    func stroke(_ code: CGKeyCode, _ flags: CGEventFlags = [], _ text: String? = nil) {
        checkFocus()
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
                else { refuse("event_failed") }
            event.flags = flags
            if let text = text {
                Array(text.utf16).withUnsafeBufferPointer {
                    event.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress!)
                }
            }
            event.post(tap: .cghidEventTap)
        }
    }
    if args["clear-first"] == "1" {
        stroke(0, .maskCommand)
        usleep(50000)
        stroke(51)
    }
    for action in actions {
        var remaining = action.delayMs
        while remaining > 0 {
            let step = min(remaining, 100)
            usleep(useconds_t(step * 1000))
            remaining -= step
            if remaining > 0 { checkFocus() }
        }
        if action.kind == "backspace" { stroke(51); continue }
        let text = action.ch!
        let ch = text.first!
        let base = shifted[ch] ?? text.lowercased().first!
        let code = ch == " " ? 49 : (chars[base] ?? 0)
        stroke(code, shifted[ch] != nil || (ch.isASCII && ch.isUppercase) ? .maskShift : [], text)
    }
    emit(["ok": true, "restoredFocus": handBackFocus(from: front)])
    exit(0)
}

if command == "key" {
    // US-layout virtual key codes. Named keys first, then single characters.
    let named: [String: CGKeyCode] = [
        "enter": 36, "return": 36, "escape": 53, "esc": 53, "tab": 48, "space": 49, " ": 49,
        "backspace": 51, "delete": 117, "arrowup": 126, "up": 126, "arrowdown": 125, "down": 125,
        "arrowleft": 123, "left": 123, "arrowright": 124, "right": 124, "home": 115, "end": 119,
        "pageup": 116, "pagedown": 121,
    ]
    let name = (args["key"] ?? "").lowercased()
    guard let code = named[name] ?? (name.count == 1 ? chars[name.first!] : nil) else {
        refuse("unknown_key", ["key": name])
    }
    var flags = CGEventFlags()
    let mods = Set((args["mods"] ?? "").lowercased().split(separator: ",").map(String.init).filter { !$0.isEmpty })
    for m in mods {
        switch m {
        case "cmd", "meta": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "option": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        default: refuse("unknown_modifier", ["modifier": m])
        }
    }
    // Quitting the browser or force-quitting apps is never what an agent should do with one key.
    if flags.contains(.maskCommand) && (name == "q" || (flags.contains(.maskAlternate) && code == 53)) {
        refuse("refused_combo", ["key": name, "mods": args["mods"] ?? ""])
    }
    guard let front = frontmost(), front.bundleIdentifier == expect else {
        refuse("wrong_frontmost_app", ["frontmost": frontmost()?.bundleIdentifier ?? ""])
    }
    let src = CGEventSource(stateID: .hidSystemState)
    for down in [true, false] {
        let e = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: down)!
        e.flags = flags
        e.post(tap: .cghidEventTap)
        usleep(30_000)
    }
    emit(["ok": true, "restoredFocus": handBackFocus(from: front)])
    exit(0)
}

struct Waypoint: Decodable {
    let x, y, delayMs: Double
}

guard let dpr = Double(args["dpr"] ?? ""), dpr > 0 else { refuse("invalid_dpr") }
var path: [(CGPoint, useconds_t)] = []
let target: CGPoint
let hold = Int(args["hold-ms"] ?? "60") ?? -1
let dwell = Int(args["dwell-ms"] ?? "40") ?? -1
guard (0...1000).contains(hold), (0...1000).contains(dwell) else { refuse("invalid_timing") }
if command == "move" || (command == "click" && args["path"] != nil) {
    let steps: [Waypoint]
    if command == "click" {
        steps = (args["path"] ?? "").split(separator: ";").map { item in
            let fields = item.split(separator: ",", omittingEmptySubsequences: false)
            guard fields.count == 3, let x = Double(fields[0]), let y = Double(fields[1]),
                  let delay = Double(fields[2]) else { refuse("invalid_path") }
            return Waypoint(x: x, y: y, delayMs: delay)
        }
        guard let end = steps.last, Double(args["x"] ?? "") == end.x,
              Double(args["y"] ?? "") == end.y else { refuse("invalid_path") }
    } else {
        guard let data = args["path-json"]?.data(using: .utf8),
              let decoded = try? JSONDecoder().decode([Waypoint].self, from: data)
        else { refuse("invalid_path") }
        steps = decoded
    }
    guard expect == "app.zen-browser.zen",
          !steps.isEmpty, steps.count <= 512,
          steps.allSatisfy({ $0.delayMs >= 0 }), steps.reduce(0, { $0 + $1.delayMs }) <= 5000
    else { refuse("invalid_path") }
    // The server plans in the destination screen's CSS space, including the start.
    // Switching backing scale mid-flight would make the pointer jump between displays.
    guard let end = steps.last, let (destination, scale) = cssToPoints(end.x, end.y, dpr)
    else { refuse("point_offscreen") }
    let displays = NSScreen.screens.map(displayBounds)
    for step in steps {
        let point = CGPoint(x: step.x * dpr / scale, y: step.y * dpr / scale)
        guard displays.contains(where: { $0.contains(point) }) else { refuse("point_offscreen") }
        path.append((point, useconds_t(step.delayMs * 1000)))
    }
    target = destination
} else {
    guard let x = Double(args["x"] ?? ""), let y = Double(args["y"] ?? "") else { exit(2) }
    guard let (point, _) = cssToPoints(x, y, dpr) else { refuse("point_offscreen", ["x": x, "y": y]) }
    target = point
}

guard let front = frontmost(), front.bundleIdentifier == expect else {
    refuse("wrong_frontmost_app", ["frontmost": frontmost()?.bundleIdentifier ?? ""])
}

// Topmost window under the point must be the expected app's. Windows are listed front to back.
// Re-checked for up to ~1s: a Zen space switch or app activation briefly puts transient
// system windows (seen: a Dock window) over the screen, and they are gone a moment later.
func ownerAtPoint() -> (pid: Int, name: String, detail: String)? {
    let windows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
    for w in windows {
        guard let b = w[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: b as CFDictionary), rect.contains(target) else { continue }
        if let alpha = w[kCGWindowAlpha as String] as? Double, alpha <= 0 { continue }
        let name = w[kCGWindowOwnerName as String] as? String ?? ""
        if name == "Window Server" { continue }
        // The Dock keeps an invisible screen-sized window (layer 20) over a frontmost app;
        // clicks pass through it. The visible Dock is a strip, never a whole screen.
        if name == "Dock", NSScreen.screens.contains(where: {
            abs($0.frame.width - rect.width) < 1 && abs($0.frame.height - rect.height) < 1
        }) { continue }
        let layer = w[kCGWindowLayer as String] as? Int ?? 0
        return (w[kCGWindowOwnerPID as String] as? Int ?? -1, name,
                "layer \(layer), \(Int(rect.width))x\(Int(rect.height)) at \(Int(rect.minX)),\(Int(rect.minY))")
    }
    return nil
}
var owner = ownerAtPoint()
for _ in 0..<6 where owner?.pid != Int(front.processIdentifier) {
    usleep(200_000)
    owner = ownerAtPoint()
}
guard let o = owner, o.pid == Int(front.processIdentifier) else {
    refuse("point_covered", ["coveredBy": owner.map { "\($0.name) (\($0.detail))" } ?? "nothing"])
}
_ = o
let restore = args["keep-cursor"] == nil ? CGEvent(source: nil)?.location : nil
let finalPt = restore ?? target
let finalCursor = ["x": finalPt.x, "y": finalPt.y]
let src = CGEventSource(stateID: .hidSystemState)
if !path.isEmpty {
    for (index, waypoint) in path.enumerated() {
        var remaining = waypoint.1
        while remaining > 0 {
            let chunk = min(remaining, 500_000)
            usleep(chunk)
            remaining -= chunk
        }
        guard !screenLocked(), frontmost()?.processIdentifier == front.processIdentifier,
              index != path.count - 1 || ownerAtPoint()?.pid == Int(front.processIdentifier),
              let event = CGEvent(mouseEventSource: src, mouseType: .mouseMoved,
                                  mouseCursorPosition: waypoint.0, mouseButton: .left) else {
            if let r = restore { CGWarpMouseCursorPosition(r) }
            refuse("move_interrupted")
        }
        event.post(tap: .cghidEventTap)
    }
}
if command == "move" {
    if let r = restore {
        usleep(20_000)
        CGWarpMouseCursorPosition(r)
    }
    emit(["ok": true, "cursor": finalCursor, "restoredFocus": handBackFocus(from: front)])
    exit(0)
}

func post(_ type: CGEventType) {
    let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: target, mouseButton: .left)!
    if type != .mouseMoved { e.setIntegerValueField(.mouseEventClickState, value: 1) }
    e.post(tap: .cghidEventTap)
}
if command == "scroll" {
    struct ScrollTick: Decodable {
        let dx, dy, delayMs: Double
    }
    guard expect == "app.zen-browser.zen",
          let data = args["ticks-json"]?.data(using: .utf8),
          let ticks = try? JSONDecoder().decode([ScrollTick].self, from: data),
          (1...200).contains(ticks.count),
          ticks.allSatisfy({ (0...2000).contains($0.delayMs) &&
              abs($0.dx) <= Double(Int32.max) && abs($0.dy) <= Double(Int32.max) })
    else { refuse("invalid_ticks") }

    func restoreCursor() {
        if let r = restore { CGWarpMouseCursorPosition(r) }
    }
    func stopScroll(_ reason: String) -> Never {
        restoreCursor()
        refuse(reason)
    }
    func checkScrollTarget() {
        if screenLocked() { stopScroll("screen_locked") }
        guard let current = frontmost(), current.bundleIdentifier == expect,
              current.processIdentifier == front.processIdentifier else { stopScroll("wrong_frontmost_app") }
        if ownerAtPoint()?.pid != Int(front.processIdentifier) { stopScroll("point_covered") }
    }
    checkScrollTarget()
    post(.mouseMoved)
    for tick in ticks {
        if tick.delayMs > 0 { Thread.sleep(forTimeInterval: tick.delayMs / 1000) }
        checkScrollTarget()
        // Positive Quartz wheel1 moves the viewport up (decreases scrollY).
        // Firefox negates both AppKit axes, so invert scrollBy(dx, dy) here.
        guard let event = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2,
            wheel1: Int32((-tick.dy).rounded()), wheel2: Int32((-tick.dx).rounded()), wheel3: 0)
        else { stopScroll("event_creation_failed") }
        event.location = target
        event.post(tap: .cghidEventTap)
    }
    usleep(60_000)
    restoreCursor()
    emit(["ok": true, "ticks": ticks.count, "cursor": finalCursor, "points": ["x": target.x, "y": target.y],
          "restoredFocus": handBackFocus(from: front)])
    exit(0)
}

if path.isEmpty { post(.mouseMoved) }
Thread.sleep(forTimeInterval: Double(dwell) / 1000)
func abortClick(_ reason: String) -> Never {
    if let r = restore { CGWarpMouseCursorPosition(r) }
    refuse(reason)
}
// Hover can open an overlay. Ask the extension to hit-test again before pressing.
if args["verify"] == "1" {
    FileHandle.standardError.write(Data("verify\n".utf8))
    var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    guard poll(&input, 1, 2000) > 0, readLine() == "ok" else { abortClick("verification_failed") }
}
if screenLocked() { abortClick("screen_locked") }
if frontmost()?.processIdentifier != front.processIdentifier { abortClick("wrong_frontmost_app") }
if ownerAtPoint()?.pid != Int(front.processIdentifier) { abortClick("point_covered") }
post(.leftMouseDown)
Thread.sleep(forTimeInterval: Double(hold) / 1000)
post(.leftMouseUp)
usleep(60_000)
if let r = restore { CGWarpMouseCursorPosition(r) }

emit(["ok": true, "cursor": finalCursor, "points": ["x": target.x, "y": target.y], "restoredFocus": handBackFocus(from: front)])

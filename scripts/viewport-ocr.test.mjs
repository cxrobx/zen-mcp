import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { viewportText } from "../server/dist/viewport-ocr.js";

test("Vision reads synthetic viewport pixels without using a browser", { skip: process.platform !== "darwin" }, async () => {
  const png = execFileSync("/usr/bin/swift", ["-e", `
    import AppKit
    let image = NSImage(size: NSSize(width: 640, height: 120))
    image.lockFocus()
    NSColor.white.setFill()
    NSRect(x: 0, y: 0, width: 640, height: 120).fill()
    ("Visible sample text" as NSString).draw(at: NSPoint(x: 30, y: 30),
      withAttributes: [.font: NSFont.systemFont(ofSize: 48), .foregroundColor: NSColor.black])
    image.unlockFocus()
    let bitmap = NSBitmapImageRep(data: image.tiffRepresentation!)!
    FileHandle.standardOutput.write(bitmap.representation(using: .png, properties: [:])!)
  `]);
  assert.match(await viewportText(png), /visible sample text/i);
});

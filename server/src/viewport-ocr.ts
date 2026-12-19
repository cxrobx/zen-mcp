import { execFile } from "node:child_process";

// Keep the captured pixels off disk and out of argv. Only fixed source goes to Swift.
const recognize = `
import Foundation
import Vision
let data = FileHandle.standardInput.readDataToEndOfFile()
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
try VNImageRequestHandler(data: data, options: [:]).perform([request])
for line in request.results ?? [] {
    if let best = line.topCandidates(1).first { print(best.string) }
}
`;

export function viewportText(png: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("/usr/bin/swift", ["-e", recognize], {
      timeout: 30000, maxBuffer: 512 * 1024,
    }, (error, stdout) => {
      if (error) reject(new Error("Local OCR failed. Requires macOS with Swift and Vision."));
      else resolve(stdout.trim());
    });
    child.stdin!.on("error", () => reject(new Error("Could not deliver screenshot to local OCR.")));
    child.stdin!.end(png);
  });
}

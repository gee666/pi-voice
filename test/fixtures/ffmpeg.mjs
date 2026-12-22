#!/usr/bin/env node
import { writeFileSync } from "node:fs";

if (process.argv.at(-1) === "pipe:1") {
  // Simulate the last buffered audio that ffmpeg emits only on a graceful stop.
  process.on("SIGINT", () => {
    process.stdout.end(Buffer.alloc(4800, 7));
    process.stdin.pause();
  });
  process.stdin.resume();
  // Signal that capture is running and the SIGINT handler is installed.
  process.stdout.write(Buffer.alloc(4800, 1));
} else {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  writeFileSync(process.env.PI_VOICE_TEST_PLAYBACK, Buffer.concat(chunks));
}

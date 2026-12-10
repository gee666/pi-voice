import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { AudioPlayer, MicRecorder, type ChildLike, type SpawnLike } from "../extensions/audio.ts";

class FakeChild extends EventEmitter implements ChildLike {
  stdout = new EventEmitter() as unknown as NodeJS.ReadableStream;
  stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
  written: Buffer[] = [];
  ended = false;
  killed = false;
  stdin = Object.assign(new EventEmitter(), {
    write: (chunk: Buffer) => {
      this.written.push(chunk);
      return true;
    },
    end: () => {
      this.ended = true;
      this.emit("stdinEnd");
    },
  }) as unknown as ChildLike["stdin"];

  kill(): void {
    this.killed = true;
    this.emit("exit", 0);
  }

  // helpers
  pushStdout(chunk: Buffer): void {
    this.stdout.emit("data", chunk);
  }

  exitNow(code = 0): void {
    this.emit("exit", code);
  }
}

function fakeSpawner(children: FakeChild[]): { spawn: SpawnLike; calls: Array<{ command: string; args: string[] }> } {
  const calls: Array<{ command: string; args: string[] }> = [];
  let index = 0;
  const spawn: SpawnLike = (command, args) => {
    calls.push({ command, args });
    const child = children[Math.min(index, children.length - 1)];
    index++;
    return child;
  };
  return { spawn, calls };
}

test("recorder starts with pulse by default and streams PCM chunks", async () => {
  const child = new FakeChild();
  const { spawn, calls } = fakeSpawner([child]);
  const chunks: Buffer[] = [];
  const recorder = await MicRecorder.start({
    spawner: spawn,
    startupGraceMs: 20,
    onChunk: (pcm) => chunks.push(pcm),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "ffmpeg");
  assert.deepEqual(calls[0].args.slice(0, 6), ["-hide_banner", "-loglevel", "error", "-f", "pulse", "-i"]);
  assert.deepEqual(calls[0].args.slice(-3), ["-f", "s16le", "pipe:1"]);
  assert.ok(calls[0].args.includes("24000"));

  child.pushStdout(Buffer.from([1, 2, 3]));
  child.pushStdout(Buffer.from([4, 5]));
  assert.deepEqual(chunks, [Buffer.from([1, 2, 3]), Buffer.from([4, 5])]);

  recorder.stop();
  assert.equal(child.killed, true);
});

test("recorder falls back from pulse to alsa when pulse fails at startup", async () => {
  const pulseChild = new FakeChild();
  const alsaChild = new FakeChild();
  const { spawn, calls } = fakeSpawner([pulseChild, alsaChild]);

  const startPromise = MicRecorder.start({ spawner: spawn, startupGraceMs: 20 });
  // pulse dies during the grace period
  pulseChild.stderr.emit("data", "pulse connect failed");
  setTimeout(() => pulseChild.exitNow(1), 5);

  const recorder = await startPromise;
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes("pulse"));
  assert.ok(calls[1].args.includes("alsa"));
  recorder.stop();
});

test("recorder throws when every backend fails", async () => {
  const children = [new FakeChild(), new FakeChild()];
  let index = 0;
  const spawn: SpawnLike = () => {
    const child = children[Math.min(index, children.length - 1)];
    index++;
    // Each child dies shortly after being spawned, within the grace period.
    setTimeout(() => child.exitNow(1), 5);
    return child;
  };
  const startPromise = MicRecorder.start({ spawner: spawn, startupGraceMs: 20 });
  await assert.rejects(startPromise, /No working audio input backend/);
});

test("recorder honors custom device and backend", async () => {
  const child = new FakeChild();
  const { spawn, calls } = fakeSpawner([child]);
  const recorder = await MicRecorder.start({
    spawner: spawn,
    startupGraceMs: 20,
    backend: "alsa",
    device: "plughw:CARD=Headsets",
  });
  assert.ok(calls[0].args.includes("alsa"));
  assert.ok(calls[0].args.includes("plughw:CARD=Headsets"));
  recorder.stop();
});

test("player starts, writes PCM, drains on endInput, resolves done on exit", async () => {
  const child = new FakeChild();
  const { spawn, calls } = fakeSpawner([child]);
  const player = await AudioPlayer.start({ spawner: spawn, startupGraceMs: 20 });

  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes("-f"), "has format args");
  assert.ok(calls[0].args.includes("pulse"));
  assert.ok(calls[0].args.includes("pipe:0"));

  player.write(Buffer.from([1, 2]));
  player.write(Buffer.alloc(0)); // ignored
  assert.deepEqual(child.written, [Buffer.from([1, 2])]);

  player.endInput();
  assert.equal(child.ended, true);
  child.exitNow(0);
  await player.done();
});

test("player falls back from pulse to alsa", async () => {
  const pulseChild = new FakeChild();
  const alsaChild = new FakeChild();
  const { spawn, calls } = fakeSpawner([pulseChild, alsaChild]);

  const startPromise = AudioPlayer.start({ spawner: spawn, startupGraceMs: 20 });
  setTimeout(() => pulseChild.exitNow(1), 5);
  const player = await startPromise;
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes("pulse"));
  assert.ok(calls[1].args.includes("alsa"));
  player.stop();
});

test("player stop kills the process and resolves done", async () => {
  const child = new FakeChild();
  const { spawn } = fakeSpawner([child]);
  const player = await AudioPlayer.start({ spawner: spawn, startupGraceMs: 20 });
  player.stop();
  await player.done();
  assert.equal(child.killed, true);
});

test("player write after stop does nothing", async () => {
  const child = new FakeChild();
  const { spawn } = fakeSpawner([child]);
  const player = await AudioPlayer.start({ spawner: spawn, startupGraceMs: 20 });
  player.stop();
  child.written.length = 0;
  player.write(Buffer.from([9]));
  assert.deepEqual(child.written, []);
});
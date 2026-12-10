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
// ------------------------------------------------ graceful stop / reporting

class DrainingChild extends FakeChild {
  signals: Array<string | undefined> = [];
  override kill(signal?: NodeJS.Signals): void {
    this.signals.push(signal);
    if (signal === "SIGINT") {
      // ffmpeg flushes what it still has, then ends stdout and exits.
      setTimeout(() => {
        this.pushStdout(Buffer.from([7, 7]));
        this.stdout.emit("end");
        this.emit("exit", 255, null);
      }, 5);
      return;
    }
    super.kill();
  }
}

test("recorder drainAndStop forwards the flushed tail, then stops", async () => {
  const child = new DrainingChild();
  const { spawn } = fakeSpawner([child]);
  const chunks: Buffer[] = [];
  const errors: string[] = [];
  const recorder = await MicRecorder.start({ spawner: spawn, startupGraceMs: 10, onChunk: (pcm) => chunks.push(pcm), onError: (m) => errors.push(m) });
  await recorder.drainAndStop(200);
  assert.deepEqual(chunks, [Buffer.from([7, 7])]);
  assert.equal(child.signals[0], "SIGINT");
  assert.deepEqual(errors, [], "a requested stop is not an error");
  child.pushStdout(Buffer.from([9]));
  assert.equal(chunks.length, 1, "nothing is forwarded after the stop");
});

test("recorder drainAndStop is bounded when ffmpeg ignores SIGINT", async () => {
  const child = new FakeChild();
  child.kill = function (this: FakeChild, signal?: NodeJS.Signals) {
    if (signal !== "SIGINT") { this.killed = true; this.emit("exit", null, "SIGTERM"); }
  } as FakeChild["kill"];
  const { spawn } = fakeSpawner([child]);
  const recorder = await MicRecorder.start({ spawner: spawn, startupGraceMs: 10 });
  const started = Date.now();
  await recorder.drainAndStop(50);
  assert.ok(Date.now() - started < 500);
  assert.equal(child.killed, true);
});

test("recorder reports an unexpected exit by signal", async () => {
  const child = new FakeChild();
  const { spawn } = fakeSpawner([child]);
  const errors: string[] = [];
  await MicRecorder.start({ spawner: spawn, startupGraceMs: 10, onError: (m) => errors.push(m) });
  child.emit("exit", null, "SIGKILL");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /signal SIGKILL/);
});

test("a missing ffmpeg is reported as such, not as a backend failure", async () => {
  const children: FakeChild[] = [];
  const spawn: SpawnLike = () => {
    const child = new FakeChild();
    children.push(child);
    setTimeout(() => child.emit("error", Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" })), 2);
    return child;
  };
  await assert.rejects(MicRecorder.start({ spawner: spawn, startupGraceMs: 10 }), /"ffmpeg" was not found/);
  assert.equal(children.length, 1, "does not retry another backend");
  await assert.rejects(AudioPlayer.start({ spawner: spawn, startupGraceMs: 10 }), /"ffmpeg" was not found/);
});

test("startup stderr is bounded and only the last lines are reported", async () => {
  const spawn: SpawnLike = () => {
    const child = new FakeChild();
    setTimeout(() => {
      child.stderr!.emit("data", "x".repeat(100000) + "\nfirst\nlast line");
      child.exitNow(1);
    }, 2);
    return child;
  };
  await assert.rejects(MicRecorder.start({ spawner: spawn, startupGraceMs: 10 }), (error: Error) => {
    assert.match(error.message, /Last error: first last line$/);
    assert.ok(error.message.length < 300);
    return true;
  });
});

test("player reports an unexpected exit but not a normal drain", async () => {
  const child = new FakeChild();
  const { spawn } = fakeSpawner([child]);
  const errors: string[] = [];
  const player = await AudioPlayer.start({ spawner: spawn, startupGraceMs: 10, onError: (m) => errors.push(m) });
  child.exitNow(1);
  await player.done();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Speaker playback stopped unexpectedly \(exit 1\)/);

  const child2 = new FakeChild();
  const errors2: string[] = [];
  const player2 = await AudioPlayer.start({ spawner: fakeSpawner([child2]).spawn, startupGraceMs: 10, onError: (m) => errors2.push(m) });
  player2.endInput();
  child2.exitNow(0);
  await player2.done();
  assert.deepEqual(errors2, []);
});

/** ffmpeg blocked on a read: ignores SIGTERM, only SIGKILL (or stdin EOF) ends it. */
class StubbornChild extends FakeChild {
  signals: string[] = [];
  stdinDestroyed = false;
  constructor(exitOnStdinDestroy: boolean) {
    super();
    (this.stdin as unknown as { destroy: () => void }).destroy = () => {
      this.stdinDestroyed = true;
      if (exitOnStdinDestroy) this.emit("exit", 0, null);
    };
  }
  override kill(signal?: string): void {
    this.signals.push(signal ?? "SIGTERM");
    if (signal === "SIGKILL") this.emit("exit", null, "SIGKILL");
  }
}

test("player stop: closes stdin so a player blocked on an idle pipe exits (no orphaned ffmpeg)", async () => {
  const child = new StubbornChild(true);
  const { spawn } = fakeSpawner([child]);
  const player = await AudioPlayer.start({ spawner: spawn, startupGraceMs: 10 });
  player.stop();
  await player.done();
  assert.equal(child.stdinDestroyed, true);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.deepEqual(child.signals, ["SIGTERM"], "no SIGKILL needed once it exited");
});

test("player stop: force-kills ffmpeg that ignores SIGTERM", async () => {
  const child = new StubbornChild(false);
  const { spawn } = fakeSpawner([child]);
  const player = await AudioPlayer.start({ spawner: spawn, startupGraceMs: 10 });
  player.stop();
  await player.done();
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
});

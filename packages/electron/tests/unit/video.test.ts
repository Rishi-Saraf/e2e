import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PageTarget } from '../../src/page.ts';
import { Recorder } from '../../src/video.ts';

/** A call the test answers when it chooses. */
interface Held {
  readonly answer: () => void;
  /** Settles once the call was sent. */
  readonly sent: Promise<void>;
}

/**
 * The part of a page target a recording drives: its DevTools session, which
 * answers every call at once unless the test holds that method, and whether
 * a screencast runs on it.
 */
class FakePage {
  recording = false;

  setRecording(active: boolean): void {
    this.recording = active;
  }

  readonly generation = 0;
  readonly sent: string[] = [];
  listeners = 0;
  private readonly holds = new Map<string, { answer: () => void; onSent: () => void }[]>();

  readonly session = {
    send: (method: string): Promise<unknown> => {
      this.sent.push(method);
      const answer = method === 'Page.getLayoutMetrics' ? { cssVisualViewport: { clientWidth: 100, clientHeight: 100 } } : method === 'Page.captureScreenshot' ? { data: 'AAAA' } : {};
      const held = this.holds.get(method)?.shift();
      if (held === undefined) return Promise.resolve(answer);
      held.onSent();
      return new Promise((resolve) => {
        held.answer = () => resolve(answer);
      });
    },
    on: (): (() => void) => {
      this.listeners += 1;
      let on = true;
      return () => {
        if (on) this.listeners -= 1;
        on = false;
      };
    },
  };

  /** Holds the next call of `method` until the returned `answer` is called. */
  hold(method: string): Held {
    let onSent = (): void => undefined;
    const sent = new Promise<void>((resolve) => {
      onSent = resolve;
    });
    const held = { answer: (): void => undefined, onSent };
    this.holds.set(method, [...(this.holds.get(method) ?? []), held]);
    return { answer: () => held.answer(), sent };
  }

  isClosed(): boolean {
    return false;
  }

  asTarget(): PageTarget {
    return this as unknown as PageTarget;
  }
}

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(process.platform === 'win32')('Recorder', () => {
  it('starts no screencast for a window switch that the end of the recording left waiting', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-video-'));
    directories.push(directory);
    // An encoder that takes every frame and writes nothing.
    const encoder = path.join(directory, 'ffmpeg.sh');
    writeFileSync(encoder, '#!/bin/sh\ncat > /dev/null\n', { mode: 0o755 });
    const one = new FakePage();
    const two = new FakePage();
    const startOne = one.hold('Page.startScreencast');
    const recorder = new Recorder(encoder, directory, 'video.webm', () => true);
    recorder.follow(one.asTarget());
    recorder.follow(two.asTarget());
    const stopping = recorder.stop();
    // The switch to the first window ends a second into the two the recording's end waits; the switch to the second then waits on the first's stop past them.
    const stopOne = one.hold('Page.stopScreencast');
    await wait(1000);
    startOne.answer();
    await stopping;
    stopOne.answer();
    await wait(100);
    expect(two.sent).not.toContain('Page.startScreencast');
    expect(two.recording).toBe(false);
    expect(two.listeners).toBe(0);
  });

  it('creates no recording directory for a window answered after the recording was abandoned', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-video-'));
    directories.push(directory);
    const encoder = path.join(directory, 'ffmpeg.sh');
    writeFileSync(encoder, '#!/bin/sh\ncat > /dev/null\n', { mode: 0o755 });
    const page = new FakePage();
    const layout = page.hold('Page.getLayoutMetrics');
    const recorder = new Recorder(encoder, directory, path.join('videos', 'video.webm'), () => true);
    recorder.follow(page.asTarget());
    await layout.sent;
    // A dispose that stops waiting for the abandon removes the directory before the window answers.
    const abandoning = recorder.abandon();
    await wait(50);
    layout.answer();
    await abandoning;
    await wait(50);
    expect(page.sent).toContain('Page.getLayoutMetrics');
    expect(existsSync(path.join(directory, 'videos'))).toBe(false);
    expect(page.sent).not.toContain('Page.startScreencast');
  });
});

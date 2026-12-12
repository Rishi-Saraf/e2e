/** `ProviderVideo`: the attempt's video as the browser provider records it, through starts that outlive their budget and stops that fail. */

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderRecording } from '../../src/provider-recording.ts';
import { ProviderVideo } from '../../src/provider-video.ts';
import type { LeaseRecording } from '../../src/provider.ts';

const PAGE = {} as Page;

describe('ProviderVideo', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const videoDir = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-provider-video-'));
    dirs.push(dir);
    return dir;
  };

  /** A recording named `name` whose stop writes `<name>.mp4`, failing the first `failures` stops. */
  const recording = (name: string, stopped: string[], failures = 0): LeaseRecording => {
    let left = failures;
    const provided: ProviderRecording = {
      startedAt: '2026-09-28T10:00:00.000Z',
      async stop({ dir }) {
        stopped.push(name);
        if (left-- > 0) throw new Error('recorder unreachable');
        writeFileSync(path.join(dir, `${name}.mp4`), `${name}.mp4`);
        return { file: `${name}.mp4` };
      },
    };
    return { recording: provided, provider: 'browser provider "cloud"', leaseId: 'lease-0' };
  };

  it('stops a start that landed after its budget ran out, and keeps the recording started after it', async () => {
    const stopped: string[] = [];
    let land!: (started: LeaseRecording) => void;
    const starts = [
      () => new Promise<LeaseRecording>((resolve) => { land = resolve; }),
      async () => recording('second', stopped),
    ];
    const dir = videoDir();
    const video = new ProviderVideo(async () => starts.shift()!(), dir);
    const timedOut = new AbortController();
    const first = video.arm(PAGE, timedOut.signal);
    timedOut.abort();
    await video.arm(PAGE, new AbortController().signal);
    land(recording('first', stopped));
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(stopped).toEqual(['first']);
    const segments = await video.stop(new AbortController().signal);
    expect(await Promise.all(segments.map((segment) => ('data' in segment ? segment.data.text() : segment.url)))).toEqual(['second.mp4']);
  });

  it('leaves no file of a start that outlived its budget', async () => {
    const stopped: string[] = [];
    const dir = videoDir();
    const video = new ProviderVideo(async () => recording('late', stopped), dir);
    const timedOut = new AbortController();
    timedOut.abort();
    await expect(video.arm(PAGE, timedOut.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(stopped).toEqual(['late']);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('stops a start that lands after the handle closed and removed its directory, and leaves no directory behind', async () => {
    const stopped: string[] = [];
    let land!: (started: LeaseRecording) => void;
    const dir = videoDir();
    const video = new ProviderVideo(() => new Promise<LeaseRecording>((resolve) => { land = resolve; }), dir);
    const arming = video.arm(PAGE, new AbortController().signal);
    await video.abandon(new AbortController().signal);
    // The handle's dispose removes its directory after the session closed.
    rmSync(dir, { recursive: true, force: true });
    land(recording('late', stopped));
    await expect(arming).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(stopped).toEqual(['late']);
    expect(existsSync(dir)).toBe(false);
    expect(await video.stop(new AbortController().signal)).toEqual([]);
  });

  it('keeps the handle of a recording whose stop failed on abandon, so a later stop still ends it', async () => {
    const stopped: string[] = [];
    const video = new ProviderVideo(async () => recording('clip', stopped, 1), videoDir());
    await video.arm(PAGE, new AbortController().signal);
    await video.abandon(new AbortController().signal);
    expect(stopped).toEqual(['clip']);
    expect(await video.stop(new AbortController().signal)).toHaveLength(1);
    expect(stopped).toEqual(['clip', 'clip']);
  });

  it('keeps each recording\'s file in a directory of its own, so a second recording.mp4 never overwrites the first', async () => {
    let stops = 0;
    // Every stop writes the same file name, as a provider does.
    const named = async (): Promise<LeaseRecording> => ({
      recording: {
        startedAt: '2026-09-28T10:00:00.000Z',
        async stop({ dir }) {
          stops += 1;
          writeFileSync(path.join(dir, 'recording.mp4'), `take ${stops}`);
          return { file: 'recording.mp4' };
        },
      },
      provider: 'browser provider "cloud"',
      leaseId: 'lease-0',
    });
    const video = new ProviderVideo(named, videoDir());
    await video.arm(PAGE, new AbortController().signal);
    const [first] = await video.stop(new AbortController().signal);
    await video.arm(PAGE, new AbortController().signal);
    const [second] = await video.stop(new AbortController().signal);
    const texts = await Promise.all([first, second].map((segment) => (segment !== undefined && 'data' in segment ? segment.data.text() : undefined)));
    expect(texts).toEqual(['take 1', 'take 2']);
  });
});

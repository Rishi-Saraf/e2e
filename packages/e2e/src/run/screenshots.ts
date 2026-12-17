/** Where an attempt's `toHaveScreenshot` calls keep their screenshots, and what the run has written so far. */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TestTargetPair } from '../collect/select.ts';
import type { ResolvedConfig } from '../config/project.ts';
import type { ImageTolerance } from '@e2e-dev/core/lib/internal/image';
import type { ArtifactSink } from '@e2e-dev/core/lib/run/client';
import type { ScreenshotScale } from '@e2e-dev/core/lib/types';
import { renderSnapshotPath } from '../config/snapshot-path.ts';

/** Where one attempt keeps its screenshots, and how it names them. */
export interface ScreenshotContext {
  /** The project root; stored screenshots are reported relative to it. */
  readonly projectRoot: string;
  /** The absolute path of the stored screenshot named `stem`, as the config's `snapshotPathTemplate` places it. */
  readonly file: (stem: string) => string;
  /** The test's title path, which names a screenshot the test does not name. */
  readonly titlePath: readonly string[];
  /** A named client's filesystem key keeps its unnamed screenshots separate. */
  readonly context?: string;
  /** `--update-snapshots`: a missing or different stored screenshot is written, and the matcher passes. */
  readonly update: boolean;
  /** Without `update`, a CI run never writes into the project: a missing screenshot is only attached to the results. */
  readonly ci: boolean;
  /**
   * Stored screenshots this run wrote. A retry, a repeat, or another test
   * naming the same screenshot compares against an unreviewed file, so the
   * comparison fails rather than passes.
   */
  readonly written: WrittenScreenshots;
  /** `ignoreSnapshots`: every call passes without reading the screen or a stored screenshot. */
  readonly ignore: boolean;
  /** The tolerance a call starts from; each of its own options wins. */
  readonly tolerance: ImageTolerance;
  /** The capture scale a call starts from; a call's own `scale` wins. */
  readonly scale: ScreenshotScale;
}

/**
 * The stored screenshots a run wrote, shared by every worker: one empty
 * marker file per screenshot under the run's results directory, which the
 * runner clears of everything but the last report's files before the tests
 * start, so a marker never outlives its run.
 */
export class WrittenScreenshots {
  private readonly directory: string;

  constructor(resultsRoot: string) {
    this.directory = path.join(resultsRoot, '.written-screenshots');
  }

  /** Whether this run wrote the stored screenshot at `file`. */
  has(file: string): boolean {
    return existsSync(this.marker(file));
  }

  /** Records that this run wrote the stored screenshot at `file`. */
  add(file: string): void {
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(this.marker(file), '');
  }

  /** The marker of one stored screenshot, named by a hash of its path. */
  private marker(file: string): string {
    return path.join(this.directory, createHash('sha256').update(file).digest('hex'));
  }
}

export interface TestArtifacts extends ArtifactSink {
  readonly screenshots?: ScreenshotContext;
}

/** Only the test's client gets baselines. An MCP inspector may share its session and artifact directory. */
export function testArtifacts(config: ResolvedConfig, pair: TestTargetPair, written: WrittenScreenshots, sink: ArtifactSink): TestArtifacts {
  const file = (arg: string) => renderSnapshotPath(config.snapshotPathTemplate, {
    testFile: pair.test.file, arg, target: pair.target.name,
  });
  return {
    ...sink,
    screenshots: {
      projectRoot: config.projectRoot,
      file: (stem) => path.join(config.projectRoot, ...file(stem).split('/')),
      titlePath: pair.test.titlePath,
      update: config.updateSnapshots,
      ci: config.ci,
      written,
      ignore: config.ignoreSnapshots,
      tolerance: {
        threshold: config.toHaveScreenshot.threshold,
        maxDiffPixels: config.toHaveScreenshot.maxDiffPixels,
        maxDiffPixelRatio: config.toHaveScreenshot.maxDiffPixelRatio,
      },
      scale: config.toHaveScreenshot.scale,
    },
  };
}

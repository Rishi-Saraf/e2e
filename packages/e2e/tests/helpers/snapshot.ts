/**
 * Builds an `EngineSnapshot` from a flat node list the way tests spell one:
 * a single node is the root itself, several (or none) sit under a stable
 * `root` node, and the viewport is the fake engine's.
 */

import type { EngineSnapshot, ObservationPixels, SemanticNode } from '@e2e-dev/core/lib/engine/index';

const SNAPSHOT_VIEWPORT = { width: 1280, height: 720 } as const;

export function snapshot(
  nodes: readonly SemanticNode[],
  extra: Partial<Omit<EngineSnapshot, 'root'>> = {},
): EngineSnapshot {
  const [first] = nodes;
  const root: SemanticNode =
    nodes.length === 1 && first !== undefined
      ? first
      : { ref: { id: 'root', revision: '' }, role: 'root', children: nodes };
  return { root, viewport: SNAPSHOT_VIEWPORT, ...extra };
}

/** A 1x1 PNG: e2e reads a screenshot's size off its header, so a fake engine's must be a real one. */
export const PNG_1X1 = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));

/** A fake engine's screenshot: the 1x1 PNG at one image pixel per CSS pixel. */
export const TINY_PIXELS: ObservationPixels = { data: PNG_1X1, mediaType: 'image/png', scale: 1 };

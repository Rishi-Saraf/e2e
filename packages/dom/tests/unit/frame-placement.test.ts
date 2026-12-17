import { describe, expect, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/engine';
import { assembleTree, locatedNode, placeBoxInFrame, type FrameChild } from '../../src/project.ts';
import type { RawNodeData, RawObservedNode } from '../../src/read-node.ts';

const FRAME = { x: 40, y: 30, width: 300, height: 150 };

describe('placeBoxInFrame', () => {
  it('shifts a box inside the frame, with no origin when its corner is its own', () => {
    expect(placeBoxInFrame({ x: 10, y: 20, width: 50, height: 40 }, undefined, FRAME)).toEqual({
      rect: { x: 50, y: 50, width: 50, height: 40 },
    });
  });

  it('shifts a bordered node origin with its box', () => {
    expect(placeBoxInFrame({ x: 10, y: 20, width: 50, height: 40 }, { x: 18, y: 28 }, FRAME)).toEqual({
      rect: { x: 50, y: 50, width: 50, height: 40 },
      origin: { x: 58, y: 58 },
    });
  });

  it('keeps the unclipped corner as the origin of a box the frame clips', () => {
    expect(placeBoxInFrame({ x: 0, y: -125, width: 200, height: 400 }, undefined, FRAME)).toEqual({
      rect: { x: 40, y: 30, width: 200, height: 150 },
      origin: { x: 40, y: -95 },
    });
  });

  it('keeps a bordered origin unclipped when the frame clips the box', () => {
    expect(placeBoxInFrame({ x: 0, y: -125, width: 200, height: 400 }, { x: 1, y: -124 }, FRAME)).toEqual({
      rect: { x: 40, y: 30, width: 200, height: 150 },
      origin: { x: 41, y: -94 },
    });
  });

  it('drops the box and origin of a node outside the frame', () => {
    expect(placeBoxInFrame({ x: 0, y: 400, width: 20, height: 20 }, { x: 1, y: 401 }, FRAME)).toEqual({});
  });
});

describe('locatedNode', () => {
  const raw: RawNodeData = {
    role: 'button', name: 'Buy', labels: null, text: null, value: null, selection: null,
    inputPurpose: 'none', attributes: {}, testId: null, level: null,
    states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
    rect: { x: 10, y: 20, width: 50, height: 40 },
    origin: null,
  };
  const ref = { id: 'n1', revision: '' };

  it('keeps the box of a node in the top-level document', () => {
    expect(locatedNode(ref, raw, undefined).rect).toEqual(raw.rect);
  });

  it('places the box in the frame content box, past its border and padding', () => {
    const frame = { border: { x: 30, y: 20, width: 320, height: 170 }, inset: { x: 10, y: 10, width: 300, height: 150 }, ancestors: [] };
    expect(locatedNode(ref, raw, frame).rect).toEqual({ x: 50, y: 50, width: 50, height: 40 });
  });

  it('leaves a node of a frame with no box without one', () => {
    expect(locatedNode(ref, raw, null).rect).toBeUndefined();
  });

  describe('in a frame that overflows the frame around it', () => {
    // The outer frame's content box starts at (105, 55) and is 100 wide. The
    // inner frame sits 90 into the outer document, so only its first 10px show.
    const outer = { border: { x: 100, y: 50, width: 110, height: 90 }, inset: { x: 5, y: 5, width: 100, height: 80 } };
    const innerInOuter = { x: 90, y: 10, width: 60, height: 60 };
    const inset = { x: 0, y: 0, width: 60, height: 60 };
    const inner = { border: { x: 195, y: 65, width: 60, height: 60 }, inset, ancestors: [outer] };

    /** The node as `observe` reports it: read in the inner document, then placed through both frames. */
    function observed(rect: NonNullable<RawNodeData['rect']>): SemanticNode {
      const root: RawObservedNode = { ...raw, role: null, name: null, rect: null, parent: -1 };
      /** A document holding one node, with a child document under it when it is a frame. */
      const documentOf = (node: RawNodeData, child?: FrameChild): SemanticNode =>
        assembleTree([root, { ...node, parent: 0 }], ['root', 'node'], [], new Map(child === undefined ? [] : [[1, child]]));
      const frame = { ...root, role: 'iframe' };
      const innerDocument = documentOf({ ...raw, rect });
      const outerDocument = documentOf({ ...frame, rect: innerInOuter }, { tree: innerDocument, inset });
      const host = documentOf({ ...frame, rect: outer.border }, { tree: outerDocument, inset: outer.inset });
      // Host root, outer frame, outer root, inner frame, inner root, then the node.
      return [0, 0, 0, 0, 0].reduce((node) => node.children![0]!, host);
    }

    it('drops the box of a node the outer frame hides, as the observed tree does', () => {
      const rect = { x: 20, y: 10, width: 30, height: 20 };
      const located = locatedNode(ref, { ...raw, rect }, inner);
      expect(located.rect).toBeUndefined();
      expect(located.origin).toBeUndefined();
      expect(observed(rect).rect).toBeUndefined();
    });

    it('clips a node the outer frame cuts to the part showing, as the observed tree does', () => {
      const rect = { x: 0, y: 10, width: 30, height: 20 };
      const located = locatedNode(ref, { ...raw, rect }, inner);
      expect(located.rect).toEqual({ x: 195, y: 75, width: 10, height: 20 });
      expect(located.rect).toEqual(observed(rect).rect);
      expect(located.origin).toEqual(observed(rect).origin);
    });

    it('keeps the unclipped corner as the origin when the outer frame clips it away', () => {
      const cut = { border: { x: 55, y: 65, width: 60, height: 60 }, inset, ancestors: [outer] };
      expect(locatedNode(ref, { ...raw, rect: { x: 40, y: 10, width: 20, height: 20 } }, cut)).toMatchObject({
        rect: { x: 105, y: 75, width: 10, height: 20 },
        origin: { x: 95, y: 75 },
      });
    });

    it('leaves a node without a box when the outer frame shows nothing of its frame', () => {
      const away = { border: { x: 400, y: 65, width: 60, height: 60 }, inset, ancestors: [outer] };
      expect(locatedNode(ref, raw, away).rect).toBeUndefined();
    });
  });
});

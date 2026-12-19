/**
 * `toBeInViewport` on an Electron window through the public API: the share
 * of an element's box that shows once the window and every ancestor that
 * clips it have cut it, measured as the page renders it. Each expectation
 * matches what Chromium's `IntersectionObserver` reports for the same page.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { launch, type Context, type Locator } from '@e2e-dev/core';
import { expect } from 'e2e';
import { electron } from '../../src/engine.ts';
import { electronBinary } from './electron-binary.ts';

const PAGE = `<!doctype html><style>body{margin:0}</style>
  <div style="display:contents;overflow:hidden"><button style="width:100px;height:40px">Contents</button></div>
  <span style="overflow:hidden"><svg width="100" height="40"><g style="overflow:hidden"><svg width="100" height="40" style="overflow:hidden"><a href="#"><rect width="100" height="40"/><text x="10" y="20">Vector</text></a></svg></g></svg></span>
  <div style="transform:scale(2);transform-origin:0 0;width:100px;height:40px;overflow:hidden"><button style="width:100px;height:40px">Scaled</button><button style="position:absolute;left:80px;top:0;width:40px;height:20px;padding:0;border:0">ScaledHalf</button></div>
  <div style="overflow:clip;transform:translateZ(0);width:100px;height:40px"><button style="position:fixed;left:150px;top:0;width:50px;height:20px">Pinned</button></div>
  <div style="overflow:hidden;width:100px;height:40px;margin-top:20px"><button style="position:fixed;left:300px;top:0;width:50px;height:20px">Floating</button></div>
  <div style="overflow:hidden;width:100px;height:40px"><span style="position:relative"><button style="position:absolute;left:300px;top:0;width:50px;height:20px">Clipped</button></span></div>
  <svg width="200" height="40"><svg width="40" height="40"><a href="#" aria-label="Outside"><rect x="60" width="20" height="20"/></a></svg></svg>
  <div style="overflow:hidden;width:100px;height:40px"><span style="transform:scale(2)"><button style="position:fixed;left:300px;top:150px;width:50px;height:20px">InlineFloating</button></span></div>
  <svg style="position:absolute;left:300px;top:200px" width="100" height="100"><svg x="30" y="30" width="40" height="40" transform="rotate(45 50 50)"><a href="#" aria-label="Turned"><rect x="10" y="10" width="20" height="20"/></a></svg></svg>
  <div style="position:absolute;left:0;top:0;overflow:clip;container-type:inline-size;width:100px;height:40px"><button style="position:fixed;left:400px;top:100px;width:50px;height:20px">Queried</button></div>
  <div style="position:absolute;left:300px;top:100px;transform:scaleX(-1);border-left:40px solid;width:100px;height:40px;overflow:hidden"><button style="width:100px;height:40px">Mirrored</button></div>
  <div id="host" style="position:absolute;left:0;top:340px"><button style="margin-left:75px;width:50px;height:20px">Slotted</button></div>
  <script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<div style="overflow:hidden;width:100px"><slot></slot></div>'</script>
  <div style="position:absolute;left:420px;top:0;transform:translateZ(0);overflow:hidden;width:10px;height:10px"><dialog id="modal"><button>InDialog</button></dialog><div id="pop" popover><button>InPopover</button></div></div>
  <div style="position:absolute;left:0;top:250px;overflow:hidden;width:150.09375px;height:40px"><button style="position:absolute;left:100%;top:0;width:40px;height:20px">Beyond</button></div>
  <svg style="position:absolute;left:0;top:300px" width="200" height="60"><foreignObject width="50" height="50" style="overflow:hidden"><div style="width:150px"><button style="margin-left:80px;width:40px;height:20px">InForeign</button></div></foreignObject></svg>
  <div style="position:absolute;left:0;top:0;overflow:hidden;width:100px;height:40px;will-change:transform"><button style="position:fixed;left:200px;top:100px;width:50px;height:20px">WillTransform</button></div>
  <div style="position:absolute;left:0;top:0;overflow:hidden;width:100px;height:40px;will-change:position"><button style="position:absolute;left:200px;top:100px;width:50px;height:20px">WillPosition</button></div>
  <div style="position:absolute;left:0;top:0;overflow:hidden;width:100px;height:40px;offset-path:path('M 0 0 L 10 0')"><button style="position:fixed;left:200px;top:100px;width:50px;height:20px">OnPath</button></div>
  <div style="position:absolute;left:0;top:0;overflow:hidden;width:100px;height:40px"><span style="contain:paint"><button style="position:fixed;left:250px;top:100px;width:50px;height:20px">InlineContained</button></span></div>
  <div style="position:absolute;left:200px;top:200px;transform:rotate(90deg);border-left:50px solid;width:200px;height:40px;overflow:hidden"><button style="margin-left:-45px;width:40px;height:40px;display:block">Bordered</button></div>
  <div style="position:absolute;left:350px;top:250px;transform:rotate(90deg);border-top:40px solid;width:100px;height:40px;overflow:hidden"><button style="margin-left:40px;width:10px;height:10px;padding:0;border:0;display:block">Upright</button></div>
  <svg style="position:absolute;left:0;top:340px" width="250" height="40"><svg width="40" height="40" style="transform:translate(100px,0)"><a href="#" aria-label="ShiftedIn"><rect x="10" width="20" height="20"/></a><a href="#" aria-label="ShiftedOut"><rect x="-100" width="20" height="20"/></a></svg></svg>
  <svg style="position:absolute;left:250px;top:300px" width="200" height="80"><foreignObject style="width:80px;height:50px;overflow:hidden"><button style="width:40px;height:20px">Styled</button></foreignObject><foreignObject width="40" height="40" style="x:100px;overflow:hidden"><button style="width:20px;height:20px">Placed</button></foreignObject></svg>
  <svg style="position:absolute;left:0;top:300px" width="200" height="40"><foreignObject width="40" height="40" style="width:160px;overflow:hidden"><button style="margin-left:100px;width:40px;height:20px">Widened</button></foreignObject></svg>
  <svg style="position:absolute;left:300px;top:0;border-left:50px solid;overflow:hidden" width="100" height="40"><a href="#" aria-label="UnderBorder"><rect x="-40" width="30" height="30"/></a></svg>
  <svg style="position:absolute;left:300px;top:50px;padding-left:50px;overflow:hidden" width="100" height="40"><a href="#" aria-label="InPadding"><rect x="-40" width="30" height="30"/></a></svg>
  <div style="position:absolute;left:100px;top:200px;width:150.6px;height:40px;border:10px solid;overflow:hidden"><button style="position:absolute;right:100%;top:0;width:40px;height:20px">Before</button></div>
  <div style="position:absolute;left:0;top:150px;width:150.3px;height:40px;border:10px solid;overflow:hidden"><button style="display:block;width:100%;height:40px;padding:0;border:0">Filling</button></div>
  <div style="position:absolute;left:0;top:250px;width:99.3px;height:40px;border:3px solid;transform:scale(1.13);transform-origin:0 0;overflow:hidden"><button style="position:absolute;left:100%;top:0;width:40px;height:20px;padding:0;border:0">ScaledBeyond</button></div>
  <button style="position:absolute;left:400px;top:380px;width:1px;height:20px;padding:0;border:0;transform:scaleX(.00005)">Thinnest</button>
  <form id="shadowed-form" style="position:absolute;left:0;top:360px;width:100px;height:20px"><input name="checkVisibility"></form>
  <svg style="position:absolute;left:0;top:200px" viewBox="100 100 200 200" width="200" height="200"><svg x="100" y="100" width="50" height="50" style="transform:scale(2)"><a href="#" aria-label="Viewed"><rect x="10" y="10" width="20" height="20"/></a></svg><svg x="100" y="100" width="50" height="50" transform="translate(-50,0) scale(2)"><a href="#" aria-label="ViewedMoved"><rect x="10" y="10" width="20" height="20"/></a></svg></svg>
  <div style="position:absolute;left:200px;top:260px;width:160px;height:40px;transform:rotate(45deg);overflow-x:clip;overflow-y:visible"><button style="position:relative;left:60px;top:-70px;width:20px;height:20px">Leaning</button></div>
  <div style="position:absolute;left:100px;top:100px;width:100px;height:40px;transform:skewY(20deg);overflow-x:clip;overflow-y:visible"><button style="position:relative;left:150px;width:40px;height:20px;padding:0;border:0">SkewedOut</button></div>
  <div style="position:absolute;left:0;top:0;overflow:hidden;width:100px;height:40px;will-change:-webkit-transform"><button style="position:fixed;left:200px;top:150px;width:50px;height:20px">Prefixed</button></div>
  <div style="position:absolute;left:300px;top:360px;overflow:clip;overflow-clip-margin:20px;transform:translateZ(0);width:100px;height:40px"><button style="position:fixed;left:105px;top:5px;width:10px;height:10px;padding:0;border:0">Margined</button><button style="position:fixed;left:125px;top:5px;width:10px;height:10px;padding:0;border:0">MarginedOut</button></div>
  <div style="position:absolute;left:200px;top:20px;perspective:220px"><div style="transform:rotateY(40deg);border:10px solid;border-right-width:60px;overflow:hidden;width:100px;height:40px"><button style="margin-left:70px;width:30px;height:20px;padding:0;border:0">Tilted</button></div></div>
  <div style="position:absolute;left:0;top:0;contain:paint;width:100px;height:40px"><button style="position:fixed;left:200px;top:120px;width:50px;height:20px">Painted</button></div>
  <div style="position:absolute;left:0;top:0;contain:strict;width:100px;height:40px"><button style="position:fixed;left:260px;top:120px;width:50px;height:20px">Strict</button></div>
  <div style="position:absolute;left:0;top:0;contain:paint;overflow-clip-margin:20px;width:100px;height:40px"><button style="position:fixed;left:105px;top:5px;width:10px;height:10px;padding:0;border:0">PaintedMargined</button></div>
  <div style="position:absolute;left:0;top:0;overflow:hidden;transform-style:preserve-3d;width:100px;height:40px"><button style="position:fixed;left:200px;top:180px;width:50px;height:20px">Preserved</button></div>
  <div style="position:absolute;left:0;top:0;overflow:hidden;will-change:contain;width:100px;height:40px"><button style="position:fixed;left:260px;top:180px;width:50px;height:20px">WillContain</button></div>
  <div style="position:absolute;left:300px;top:280px;transform:translateZ(1px);border:30px solid;overflow:hidden;width:100px;height:40px"><button style="position:relative;left:-30px;width:20px;height:20px;padding:0;border:0">InBorder</button></div>
  <table style="position:absolute;left:0;top:100px;border-spacing:0"><tbody style="overflow:hidden;contain:paint"><tr style="overflow:hidden;contain:paint"><td style="width:50px;height:20px;padding:0"><button style="position:relative;left:200px;width:40px;height:20px;padding:0;border:0;display:block">InRow</button></td></tr><tr><td style="width:50px;max-width:50px;height:20px;padding:0;overflow:hidden"><button style="position:relative;left:200px;width:40px;height:20px;padding:0;border:0;display:block">InCell</button></td></tr></tbody></table>
  <svg style="position:absolute;left:0;top:0" width="200" height="200"><svg width="40" height="40" style="overflow:auto"><a href="#" aria-label="Scrollable"><rect x="60" width="20" height="20"/></a></svg><svg y="100" width="40" height="40" style="overflow-x:clip;overflow-y:visible"><a href="#" aria-label="Below"><rect y="60" width="20" height="20"/></a></svg></svg>
  <svg style="position:absolute;left:0;top:0" width="200" height="160"><svg x="20" y="20" width="80" height="40" viewBox="0 0 40 40" preserveAspectRatio="xMidYMid meet"><a href="#" aria-label="MeetIn"><rect x="10" y="10" width="20" height="20"/></a><a href="#" aria-label="MeetOut"><rect x="70" y="10" width="20" height="20"/></a></svg><svg x="20" y="80" width="80" height="40" viewBox="0 0 40 40" preserveAspectRatio="xMidYMid slice"><a href="#" aria-label="SliceOut"><rect x="10" y="32" width="10" height="8"/></a></svg></svg>
  <svg style="position:absolute;left:0;top:0" width="400" height="300"><foreignObject x="100" y="100" width="100" height="40" transform="rotate(90 150 120)" style="overflow-x:clip;overflow-y:visible"><div style="width:300px;height:300px"><button style="margin-left:120px;width:40px;height:20px;padding:0;border:0;display:block">SidewaysPast</button><button style="margin-left:20px;margin-top:20px;width:40px;height:20px;padding:0;border:0;display:block">SidewaysBelow</button></div></foreignObject></svg>
  <div style="position:absolute;left:0;top:0;content-visibility:hidden;width:100px;height:40px"><button id="skipped" style="width:40px;height:20px">Skipped</button></div>
  <details style="position:absolute;left:0;top:0"><summary>Toggle</summary><button id="in-details" style="width:40px;height:20px">InDetails</button></details>
  <table style="position:absolute;left:0;top:200px;content-visibility:hidden"><tr><td><button style="width:40px;height:20px">InHiddenTable</button></td></tr></table>`;

/** A page with no doctype, which Chromium renders in quirks mode, where body's client size reports the viewport's. */
const QUIRKS_PAGE = `<html style="overflow:hidden"><body style="margin:0;width:100px;height:40px;border:5px solid;overflow:hidden">
  <button style="position:relative;left:150px;width:40px;height:20px;padding:0;border:0;display:block">QuirkyPast</button>
  <button style="position:relative;left:50px;width:40px;height:20px;padding:0;border:0;display:block">QuirkyIn</button></body></html>`;

/** Expects `locator` to match one element that is out of view: `not.toBeInViewport()` alone passes on a locator that matches nothing. */
async function expectOutOfView(locator: Locator): Promise<void> {
  await expect(locator).toHaveCount(1);
  await expect(locator).not.toBeInViewport();
}

const MAIN = `const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => new BrowserWindow({ show: false, width: 500, height: 400, useContentSize: true }).loadURL('data:text/html,' + encodeURIComponent(process.env.E2E_PAGE)));
`;

describe('toBeInViewport on Electron', () => {
  let directory = '';
  let session: Context<ReturnType<typeof electron>>;

  /** Shows `html` in the app's window, as the app would load a page of its own. */
  async function load(html: string): Promise<void> {
    await session.app.evaluate(async ({ BrowserWindow }, page) => {
      await BrowserWindow.getAllWindows()[0]?.loadURL(`data:text/html,${encodeURIComponent(page)}`);
    }, html);
  }

  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-viewport-'));
    writeFileSync(path.join(directory, 'main.js'), MAIN);
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'viewport-test', main: 'main.js' }));
    session = await launch(electron({ executablePath: electronBinary(), env: { E2E_PAGE: PAGE } }), { app: { appPath: '.' }, cwd: directory });
    await session.app.open();
  });

  afterAll(async () => {
    try {
      await session?.dispose();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('measures through ancestors that clip no box of their own: display: contents, svg groups, inline boxes, and table rows and row groups', async () => {
    await expect(session.screen.getByRole('button', 'Contents')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('link', 'Vector')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('button', 'InRow')).toBeInViewport({ ratio: 1 });
    await expectOutOfView(session.screen.getByRole('button', 'InCell'));
  });

  it('hides an element whose content is skipped by content-visibility: hidden or a closed details, and keeps one in a table where containment does not apply', async () => {
    await expectOutOfView(session.screen.locator('#skipped'));
    await expectOutOfView(session.screen.locator('#in-details'));
    await expect(session.screen.getByRole('button', 'InHiddenTable')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.locator('#shadowed-form')).toBeInViewport({ ratio: 1 });
  });

  it('clips a fixed or absolute element only by the ancestors that contain it', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Pinned'));
    await expectOutOfView(session.screen.getByRole('button', 'Preserved'));
    await expectOutOfView(session.screen.getByRole('button', 'WillTransform'));
    await expectOutOfView(session.screen.getByRole('button', 'WillPosition'));
    await expectOutOfView(session.screen.getByRole('button', 'WillContain'));
    await expectOutOfView(session.screen.getByRole('button', 'Prefixed'));
    await expectOutOfView(session.screen.getByRole('button', 'OnPath'));
    await expectOutOfView(session.screen.getByRole('button', 'Clipped'));
    await expect(session.screen.getByRole('button', 'Floating')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('button', 'InlineFloating')).toBeInViewport({ ratio: 1 });
  });

  it('clips a fixed element by an ancestor with paint containment or overflow: clip at its overflow-clip-margin, and not by containment on an inline box', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Painted'));
    await expectOutOfView(session.screen.getByRole('button', 'Strict'));
    await expect(session.screen.getByRole('button', 'PaintedMargined')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('button', 'Margined')).toBeInViewport({ ratio: 1 });
    await expectOutOfView(session.screen.getByRole('button', 'MarginedOut'));
    await expect(session.screen.getByRole('button', 'InlineContained')).toBeInViewport({ ratio: 1 });
  });

  it('leaves a fixed element unclipped by a size container in Chromium 130 and later, whatever user agent the app sets', async () => {
    const original = await session.app.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0]?.webContents;
      const userAgent = contents?.getUserAgent() ?? '';
      contents?.setUserAgent('Mozilla/5.0 Chrome/120.0.0.0');
      return userAgent;
    });
    try {
      await expect(session.screen.getByRole('button', 'Queried')).toBeInViewport({ ratio: 1 });
    } finally {
      await session.app.evaluate(({ BrowserWindow }, userAgent) => {
        BrowserWindow.getAllWindows()[0]?.webContents.setUserAgent(userAgent);
      }, original);
    }
  });

  it('clips at the padding box of a transformed ancestor as drawn, and not along a screen axis no clipping axis of a turned ancestor runs along', async () => {
    await expect(session.screen.getByRole('button', 'Scaled')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('button', 'ScaledHalf')).toBeInViewport({ ratio: 0.4 });
    await expect(session.screen.getByRole('button', 'ScaledHalf')).not.toBeInViewport({ ratio: 0.6 });
    await expect(session.screen.getByRole('button', 'Mirrored')).toBeInViewport({ ratio: 1 });
    await expectOutOfView(session.screen.getByRole('button', 'Bordered'));
    await expect(session.screen.getByRole('button', 'Upright')).toBeInViewport({ ratio: 1 });
    await expectOutOfView(session.screen.getByRole('button', 'InBorder'));
    await expect(session.screen.getByRole('button', 'Tilted')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('button', 'Leaning')).toBeInViewport({ ratio: 1 });
    await expectOutOfView(session.screen.getByRole('button', 'SkewedOut'));
  });

  it('clips at the padding box of an ancestor with a fractional width, and at the content box of an outer svg', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Beyond'));
    await expectOutOfView(session.screen.getByRole('button', 'Before'));
    await expectOutOfView(session.screen.getByRole('button', 'ScaledBeyond'));
    await expect(session.screen.getByRole('button', 'Filling')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('button', 'Thinnest')).toBeInViewport({ ratio: 1 });
    await expectOutOfView(session.screen.getByRole('link', 'UnderBorder'));
    await expectOutOfView(session.screen.getByRole('link', 'InPadding'));
  });

  it('clips a shape at the viewport of a nested svg where its attributes, viewBox, and transforms place it', async () => {
    await expectOutOfView(session.screen.getByRole('link', 'Outside'));
    await expect(session.screen.getByRole('link', 'Turned')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('link', 'ShiftedIn')).toBeInViewport({ ratio: 1 });
    await expectOutOfView(session.screen.getByRole('link', 'ShiftedOut'));
    await expect(session.screen.getByRole('link', 'Viewed')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('link', 'ViewedMoved')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('link', 'MeetIn')).toBeInViewport({ ratio: 1 });
    await expectOutOfView(session.screen.getByRole('link', 'MeetOut'));
    await expectOutOfView(session.screen.getByRole('link', 'SliceOut'));
  });

  it('clips a shape on both axes of a nested svg whose overflow-x hides or clips, and not under overflow: auto', async () => {
    await expect(session.screen.getByRole('link', 'Scrollable')).toBeInViewport({ ratio: 1 });
    await expectOutOfView(session.screen.getByRole('link', 'Below'));
  });

  it('clips an element in a foreignObject at its box as its attributes, style, and transform draw it', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'InForeign'));
    await expect(session.screen.getByRole('button', 'Styled')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('button', 'Placed')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('button', 'Widened')).toBeInViewport({ ratio: 1 });
    await expectOutOfView(session.screen.getByRole('button', 'SidewaysPast'));
    await expect(session.screen.getByRole('button', 'SidewaysBelow')).toBeInViewport({ ratio: 1 });
  });

  it('measures through the tree as drawn: a slotted element by its shadow tree, and one in the top layer by no ancestor', async () => {
    await expect(session.screen.getByRole('button', 'Slotted')).toBeInViewport({ ratio: 0.4 });
    await expect(session.screen.getByRole('button', 'Slotted')).not.toBeInViewport({ ratio: 0.6 });

    await session.screen.evaluate(() => {
      document.querySelector('dialog')?.showModal();
      return null;
    });
    try {
      await expect(session.screen.getByRole('button', 'InDialog')).toBeInViewport({ ratio: 1 });
    } finally {
      await session.screen.evaluate(() => {
        document.querySelector('dialog')?.close();
        return null;
      });
    }

    await session.screen.evaluate(() => {
      document.getElementById('pop')?.showPopover();
      return null;
    });
    try {
      await expect(session.screen.getByRole('button', 'InPopover')).toBeInViewport({ ratio: 1 });
    } finally {
      await session.screen.evaluate(() => {
        document.getElementById('pop')?.hidePopover();
        return null;
      });
    }
  });

  it('clips by body only when html has non-visible overflow or either element has containment', async () => {
    await session.screen.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'body-probe';
      button.textContent = 'BodyProbe';
      button.style.cssText = 'position:relative;left:150px;width:40px;height:20px;padding:0;border:0;display:block';
      document.body.prepend(button);
      document.body.style.cssText = 'margin:0;width:100px;height:40px;overflow:hidden';
      return null;
    });
    try {
      const probe = session.screen.getByRole('button', 'BodyProbe');
      // Default html overflow: visible lets body's overflow propagate to the viewport.
      await expect(probe).toBeInViewport({ ratio: 1 });

      // Non-visible overflow on html stops propagation, so body clips at its own box.
      await session.screen.evaluate(() => {
        document.documentElement.style.overflow = 'hidden';
        return null;
      });
      await expectOutOfView(probe);

      // Containment on html also stops propagation.
      await session.screen.evaluate(() => {
        document.documentElement.style.overflow = '';
        document.documentElement.style.contain = 'layout';
        return null;
      });
      await expectOutOfView(probe);

      // Paint containment on body stops propagation and clips body itself even without overflow.
      await session.screen.evaluate(() => {
        document.documentElement.style.contain = '';
        document.body.style.overflow = '';
        document.body.style.contain = 'paint';
        return null;
      });
      await expectOutOfView(probe);
    } finally {
      await session.screen.evaluate(() => {
        document.getElementById('body-probe')?.remove();
        document.documentElement.style.cssText = '';
        document.body.style.cssText = '';
        return null;
      });
    }
  });

  it('clips by body at its own box in quirks mode, where its client size reports the viewport\'s', async () => {
    await load(QUIRKS_PAGE);
    try {
      await expectOutOfView(session.screen.getByRole('button', 'QuirkyPast'));
      await expect(session.screen.getByRole('button', 'QuirkyIn')).toBeInViewport({ ratio: 1 });
    } finally {
      await load(PAGE);
    }
  });

  it('clips by documentElement only under paint containment, inside its borders', async () => {
    await session.screen.evaluate(() => {
      const inside = document.createElement('button');
      inside.id = 'root-in';
      inside.textContent = 'RootIn';
      inside.style.cssText = 'position:relative;left:50px;width:30px;height:20px;padding:0;border:0;display:block';
      const outside = document.createElement('button');
      outside.id = 'root-out';
      outside.textContent = 'RootOut';
      outside.style.cssText = 'position:relative;left:105px;width:30px;height:20px;padding:0;border:0;display:block';
      document.body.prepend(outside);
      document.body.prepend(inside);
      document.documentElement.style.cssText = 'width:100px;height:60px;overflow:hidden';
      return null;
    });
    try {
      const inside = session.screen.getByRole('button', 'RootIn');
      const outside = session.screen.getByRole('button', 'RootOut');
      // Root overflow propagates to the viewport, so documentElement does not clip at 100px.
      await expect(outside).toBeInViewport({ ratio: 1 });

      // Paint containment on documentElement clips at its own padding box inside its borders.
      await session.screen.evaluate(() => {
        document.documentElement.style.cssText = 'width:100px;height:60px;border:10px solid;contain:paint';
        return null;
      });
      await expect(inside).toBeInViewport({ ratio: 1 });
      await expectOutOfView(outside);
    } finally {
      await session.screen.evaluate(() => {
        document.getElementById('root-in')?.remove();
        document.getElementById('root-out')?.remove();
        document.documentElement.style.cssText = '';
        return null;
      });
    }
  });
});

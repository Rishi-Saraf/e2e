/** Clicks inside iframes a CSS transform scales, mirrors, or rotates, in real browsers through the public API. */

import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, type Context } from '@e2e-dev/core';
import { bidi } from '../../src/engine-entry.ts';
import { BROWSERS } from './browsers.ts';

/** An iframe under `transform` holding two buttons side by side, each telling the top page it was clicked. */
function framed(transform: string): string {
  const inner = `<style>body{margin:0;display:flex}button{width:50px;height:30px;border:0;padding:0}</style><button onclick=&quot;parent.heard.push('Left')&quot;>Left</button><button onclick=&quot;parent.heard.push('Right')&quot;>Right</button>`;
  return `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:100px;height:30px;margin:40px;transform-origin:50% 50%;transform:${transform}" srcdoc="${inner}"></iframe>`;
}

const ROUTES: Record<string, string> = {
  '/nested-clipped-mirrored': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:200px;height:30px;margin:40px;transform:scaleX(-1)" src="/clipped-middle"></iframe>`,
  '/clipped-middle': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:100px;height:30px;margin-left:50px" src="/clipped-inner"></iframe>`,
  '/clipped-inner': `<!doctype html><button style="position:absolute;left:-40px;top:0;width:100px;height:30px;border:0;padding:0" onclick="top.heard.push(String(Math.round(event.offsetX)))">Clipped</button>`,
  '/far-clipped-mirrored': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:200px;height:30px;margin:40px;transform:scaleX(-1)" src="/far-clipped-middle"></iframe>`,
  '/far-clipped-middle': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:100px;height:30px;margin-left:50px" src="/far-clipped-inner"></iframe>`,
  '/far-clipped-inner': `<!doctype html><button style="position:fixed;left:60px;top:0;width:100px;height:30px;border:0;padding:0" onclick="top.heard.push(String(Math.round(event.offsetX)))">Clipped</button>`,
  '/nested-bordered-mirrored': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:200px;height:40px;margin:40px;transform:scaleX(-1)" src="/bordered-middle"></iframe>`,
  '/bordered-middle': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:100px;height:40px;margin-left:50px" src="/bordered-inner"></iframe>`,
  '/bordered-inner': `<!doctype html><style>body{margin:0}button{box-sizing:border-box;width:100px;height:40px;border:0 solid;border-left-width:2px;border-right-width:20px;padding:0}</style><button onclick="top.heard.push(event.offsetX >= 0 && event.offsetX < this.clientWidth && event.offsetY >= 0 && event.offsetY < this.clientHeight ? 'Padding' : 'Border')">Bordered</button>`,
  '/scaled': framed('scale(2)'),
  '/mirrored': framed('scaleX(-1)'),
  '/rotated': framed('rotate(20deg)'),
  '/flat-perspective': framed('perspective(200px)'),
  '/tilted-perspective': framed('perspective(200px) rotateY(30deg)'),
  '/turned': framed('rotate(90deg)'),
  '/inline-mirrored': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><span style="transform:scaleX(-1)">${framed('none').replace(/^.*<\/script>/, '')}</span>`,
  '/closed-slotted-mirrored': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><div id="host">${framed('none').replace(/^.*<\/script>/, '')}</div><script>document.getElementById('host').attachShadow({ mode: 'closed' }).innerHTML = '<div style="transform:scaleX(-1);width:180px"><slot></slot></div>'</script>`,
  '/settling': framed('none')
    .replace('transform:none', 'animation:settle 600ms linear forwards')
    .replace('<style>', '<style>@keyframes settle{from{transform:rotate(20deg)}to{transform:none}}')
    .replace("parent.heard.push('Left')", "parent.heard.push(new DOMMatrix(getComputedStyle(frameElement).transform).isIdentity ? 'Left' : 'Left, mid-turn')"),
  '/rounded-onto-neighbour': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:100px;height:30px;margin:40px;transform-origin:0 0;transform:scale(0.4)" srcdoc="<style>body{margin:0}button{position:absolute;top:0;height:30px;border:0;padding:0}</style><button style='left:28px;width:2px' onclick=&quot;parent.heard.push('Target')&quot;>Target</button><button style='left:30px;width:50px' onclick=&quot;parent.heard.push('Other')&quot;>Other</button>"></iframe>`,
  '/rounded-onto-overlay': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:100px;height:30px;margin-left:100px;transform-origin:0 0;transform:scale(0.75)" srcdoc="<style>body{margin:0}button{width:100px;height:30px;border:0;padding:0}</style><button onclick=&quot;parent.heard.push('Left')&quot;>Left</button>"></iframe><div onclick="heard.push('Overlay')" style="position:absolute;left:138px;top:0;width:100px;height:30px"></div>`,
  '/form-named-matches': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><form><input name="matches" style="display:none">${framed('none').replace(/^.*<\/script>/, '')}</form>`,
  '/motion-path-turned': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:200px;height:60px;offset-path:path('M200 200 L300 200');offset-rotate:90deg" srcdoc="<style>body{margin:0;display:flex}button{width:100px;height:60px;border:0;padding:0}</style><button onclick=&quot;parent.heard.push('Left')&quot;>Left</button><button onclick=&quot;parent.heard.push('Right')&quot;>Right</button>"></iframe>`,
  '/turned-y': framed('rotateY(30deg)'),
  '/turned-x': framed('rotateX(30deg)'),
  '/turned-y-twice': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><div style="width:180px;transform:rotateY(60deg)">${framed('rotateY(60deg)').replace(/^.*<\/script>/, '')}</div>`,
  '/turned-y-grouped': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><div style="width:180px;transform-style:preserve-3d;transform:rotateY(60deg);overflow:hidden">${framed('rotateY(60deg)').replace(/^.*<\/script>/, '')}</div>`,
  '/turned-y-in-perspective': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><div style="perspective:200px">${framed('rotateY(30deg)').replace(/^.*<\/script>/, '')}</div>`,
  '/fractional-scaled': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:100.5px;height:30px;transform-origin:0 0;transform:scale(2)" srcdoc="<style>body{margin:0}button{display:block;width:200px;height:30px;border:0;padding:0}</style><button>Wide</button>"></iframe>`,
  '/bordered-mirrored': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:100px;height:40px;margin:40px;transform:scaleX(-1)" srcdoc="<style>body{margin:0}button{box-sizing:border-box;width:100px;height:40px;border:10px solid;padding:0}</style><button onclick=&quot;parent.heard.push(event.offsetX >= 0 && event.offsetX < this.clientWidth && event.offsetY >= 0 && event.offsetY < this.clientHeight ? 'Padding' : 'Border')&quot;>Bordered</button>"></iframe>`,
  '/unequal-borders-mirrored-x': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:100px;height:40px;margin:40px;transform:scaleX(-1)" srcdoc="<style>body{margin:0}button{box-sizing:border-box;width:100px;height:40px;border:0 solid;border-left-width:2px;border-right-width:20px;padding:0}</style><button onclick=&quot;parent.heard.push(event.offsetX >= 0 && event.offsetX < this.clientWidth && event.offsetY >= 0 && event.offsetY < this.clientHeight ? 'Padding' : 'Border')&quot;>Bordered</button>"></iframe>`,
  '/unequal-borders-mirrored-y': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:100px;height:40px;margin:40px;transform:scaleY(-1)" srcdoc="<style>body{margin:0}button{box-sizing:border-box;width:100px;height:40px;border:0 solid;border-bottom-width:12px;padding:0}</style><button onclick=&quot;parent.heard.push(event.offsetX >= 0 && event.offsetX < this.clientWidth && event.offsetY >= 0 && event.offsetY < this.clientHeight ? 'Padding' : 'Border')&quot;>Bordered</button>"></iframe>`,
  '/scaled-borders-mirrored-x': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:300px;height:40px;transform:scaleX(-1);margin:40px" srcdoc="<style>body{margin:0}button{box-sizing:border-box;width:100px;height:40px;border:0 solid;padding:0;transform-origin:0 0;border-left-width:2px;border-right-width:20px;margin-left:100px;transform:scaleX(2)}</style><button onclick=&quot;parent.heard.push(event.offsetX >= 0 && event.offsetX < this.clientWidth && event.offsetY >= 0 && event.offsetY < this.clientHeight ? 'Padding' : 'Border')&quot;>Bordered</button>"></iframe>`,
  '/scaled-even-borders-mirrored-x': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:300px;height:40px;transform:scaleX(-1);margin:40px" srcdoc="<style>body{margin:0}button{box-sizing:border-box;width:100px;height:40px;border:0 solid;padding:0;transform-origin:0 0;border-width:10px;margin-left:100px;transform:scaleX(2)}</style><button onclick=&quot;parent.heard.push(event.offsetX >= 0 && event.offsetX < this.clientWidth && event.offsetY >= 0 && event.offsetY < this.clientHeight ? 'Padding' : 'Border')&quot;>Bordered</button>"></iframe>`,
  '/scaled-borders-mirrored-y': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:100px;height:120px;transform:scaleY(-1);margin:40px" srcdoc="<style>body{margin:0}button{box-sizing:border-box;width:100px;height:40px;border:0 solid;padding:0;transform-origin:0 0;border-bottom-width:12px;margin-top:20px;transform:scaleY(2)}</style><button onclick=&quot;parent.heard.push(event.offsetX >= 0 && event.offsetX < this.clientWidth && event.offsetY >= 0 && event.offsetY < this.clientHeight ? 'Padding' : 'Border')&quot;>Bordered</button>"></iframe>`,
  '/self-mirrored-borders-x': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:100px;height:40px;transform:scaleX(-1);margin:40px" srcdoc="<style>body{margin:0}button{box-sizing:border-box;width:100px;height:40px;border:0 solid;padding:0;border-left-width:20px;border-right-width:2px;transform:scaleX(-1)}</style><button onclick=&quot;parent.heard.push(event.offsetX >= 0 && event.offsetX < this.clientWidth && event.offsetY >= 0 && event.offsetY < this.clientHeight ? 'Padding' : 'Border')&quot;>Bordered</button>"></iframe>`,
  '/self-mirrored-borders-y': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:100px;height:40px;transform:scaleY(-1);margin:40px" srcdoc="<style>body{margin:0}button{box-sizing:border-box;width:100px;height:40px;border:0 solid;padding:0;border-top-width:12px;transform:scaleY(-1)}</style><button onclick=&quot;parent.heard.push(event.offsetX >= 0 && event.offsetX < this.clientWidth && event.offsetY >= 0 && event.offsetY < this.clientHeight ? 'Padding' : 'Border')&quot;>Bordered</button>"></iframe>`,
  '/inline-link-mirrored': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:200px;height:40px;margin:40px;transform:scaleX(-1)" srcdoc="<style>body{margin:0;font-size:20px}a{border:0 solid;border-left-width:2px;border-right-width:20px;transform:scaleX(-1)}</style><a href='#' onclick=&quot;event.preventDefault(); const box = this.getBoundingClientRect(); const style = getComputedStyle(this); parent.heard.push(event.clientX >= box.left + parseFloat(style.borderLeftWidth) && event.clientX < box.right - parseFloat(style.borderRightWidth) ? 'Padding' : 'Border')&quot;>Link text</a>"></iframe>`,
  '/dialog-mirrored': `<!doctype html><style>body{margin:0}dialog{padding:0;border:0}</style><script>window.heard = []</script><div style="transform:scaleX(-1)"><dialog>${framed('none').replace(/^.*<\/script>/, '')}</dialog></div><script>document.querySelector('dialog').showModal()</script>`,
  '/fractional': framed('none').replace('width:100px', 'width:100.5px'),
  '/percent': framed('none').replace('width:100px', 'width:33.3333%'),
  '/barely-widened': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:2000px;height:30px;transform-origin:0 0;transform:scaleX(1.0005)" srcdoc="<style>body{margin:0}button{display:block;width:2000px;height:30px;border:0;padding:0}</style><button>Wide</button>"></iframe>`,
  '/barely-narrowed': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:1000px;height:30px;transform-origin:0 0;transform:scaleX(0.9992)" srcdoc="<style>body{margin:0}button{display:block;width:1000px;height:30px;border:0;padding:0}</style><button>Wide</button>"></iframe>`,
  '/rotate-x-zero': framed('none;rotate:x 0deg'),
  '/rotate-y-full': framed('none;rotate:y 360deg'),
  '/rotate-vector-zero': framed('none;rotate:1 0 0 0deg'),
  '/rotate-y-half': framed('none;rotate:y 180deg'),
  '/slotted-mirrored': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><div id="host">${framed('none').replace(/^.*<\/script>/, '')}</div><script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<div style="transform:scaleX(-1);width:180px"><slot></slot></div>'</script>`,
};

describe.each(BROWSERS)('transformed frames on BiDi in %s', (browser) => {
  const server = createServer((request, response) => {
    const html = ROUTES[request.url ?? '/'];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });
  let host: Context<ReturnType<typeof bidi>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    host = await launch(bidi({ browser }), { app: { url: `http://127.0.0.1:${address.port}` } });
  });

  afterAll(async () => {
    await host?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function heard(route: string, act: (frame: ReturnType<Context<ReturnType<typeof bidi>>['screen']['frameLocator']>) => Promise<void>): Promise<string[]> {
    await using session = await host.create();
    await session.screen.navigate(route);
    await act(session.screen.frameLocator('iframe'));
    return await session.screen.evaluate<string[]>('window.heard');
  }

  it('clicks the element a scaled frame draws at the point, not the one at its unscaled place', async () => {
    expect(await heard('/scaled', (frame) => frame.getByRole('button', 'Right').click())).toEqual(['Right']);
    expect(await heard('/scaled', (frame) => frame.getByRole('button', 'Left').click())).toEqual(['Left']);
  });

  it('taps a position on an element in a scaled frame from where the frame draws the element', async () => {
    expect(await heard('/scaled', (frame) => frame.getByRole('button', 'Right').tap({ position: { x: 5, y: 5 } }))).toEqual(['Right']);
  });

  it('clicks the element a mirrored frame draws at the point', async () => {
    expect(await heard('/mirrored', (frame) => frame.getByRole('button', 'Left').click())).toEqual(['Left']);
    expect(await heard('/mirrored', (frame) => frame.getByRole('button', 'Right').tap({ position: { x: 5, y: 5 } }))).toEqual(['Right']);
  });

  it('clicks the element at the point in a frame a shadow tree mirrors around the slot it is in', async () => {
    expect(await heard('/slotted-mirrored', (frame) => frame.getByRole('button', 'Right').click())).toEqual(['Right']);
    expect(await heard('/slotted-mirrored', (frame) => frame.getByRole('button', 'Left').click())).toEqual(['Left']);
  });

  it('clicks the element at the point in a frame an inline box around it carries a transform for, which the browser does not draw', async () => {
    expect(await heard('/inline-mirrored', (frame) => frame.getByRole('button', 'Left').click())).toEqual(['Left']);
  });

  it('clicks the element at the point in a frame a closed shadow tree mirrors around the slot it is in', async () => {
    expect(await heard('/closed-slotted-mirrored', (frame) => frame.getByRole('button', 'Right').click())).toEqual(['Right']);
    expect(await heard('/closed-slotted-mirrored', (frame) => frame.getByRole('button', 'Left').click())).toEqual(['Left']);
  });

  it('clicks the element at the point in a frame in a modal dialog, which a mirrored ancestor of the dialog does not draw', async () => {
    expect(await heard('/dialog-mirrored', (frame) => frame.getByRole('button', 'Left').click())).toEqual(['Left']);
    expect(await heard('/dialog-mirrored', (frame) => frame.getByRole('button', 'Right').click())).toEqual(['Right']);
  });

  it('reads an element in a frame with a fractional width at its own size, as the frame is not scaled', async () => {
    await using session = await host.create();
    await session.screen.navigate('/fractional');
    const box = await session.screen.frameLocator('iframe').getByRole('button', 'Left').boundingBox();
    expect(box?.width).toBeCloseTo(50, 3);
    expect(box?.x).toBeCloseTo(40, 3);
  });

  it('reads an element in a frame a transform scales by a hair at the size the frame draws it', async () => {
    await using session = await host.create();
    await session.screen.navigate('/barely-widened');
    expect((await session.screen.frameLocator('iframe').getByRole('button', 'Wide').boundingBox())?.width).toBeCloseTo(2001, 2);
    await session.screen.navigate('/barely-narrowed');
    expect((await session.screen.frameLocator('iframe').getByRole('button', 'Wide').boundingBox())?.width).toBeCloseTo(999.2, 2);
  });

  it('reads an element in a frame with a percentage width at its own size, with no fraction of a pixel added', async () => {
    await using session = await host.create();
    await session.screen.navigate('/percent');
    expect(await session.screen.frameLocator('iframe').getByRole('button', 'Left').boundingBox()).toEqual({ x: 40, y: 40, width: 50, height: 30 });
  });

  it.each(['/rotate-x-zero', '/rotate-y-full', '/rotate-vector-zero'])('clicks in a frame %s, a rotation about another axis that leaves it upright', async (route) => {
    expect(await heard(route, (frame) => frame.getByRole('button', 'Right').click({ timeout: 2000 }))).toEqual(['Right']);
  });

  it('clicks and taps a position in a frame a half turn about y mirrors, where the page draws it', async () => {
    expect(await heard('/rotate-y-half', (frame) => frame.getByRole('button', 'Left').click({ timeout: 2000 }))).toEqual(['Left']);
    expect(await heard('/rotate-y-half', (frame) => frame.getByRole('button', 'Right').tap({ position: { x: 5, y: 5 }, timeout: 2000 }))).toEqual(['Right']);
  });

  it('waits for a frame whose rotation settles to upright, then clicks the element', async () => {
    expect(await heard('/settling', (frame) => frame.getByRole('button', 'Left').click({ timeout: 5000 }))).toEqual(['Left']);
  });

  it('refuses a click whose whole-pixel point in a scaled frame lands on another element or on something over the frame', async () => {
    for (const [route, name, reason] of [
      ['/rounded-onto-neighbour', 'Target', 'would receive the click'],
      ['/rounded-onto-overlay', 'Left', 'something covers the frame'],
    ] as const) {
      await using session = await host.create();
      await session.screen.navigate(route);
      await expect(session.screen.frameLocator('iframe').getByRole('button', name).click({ timeout: 1000 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining(reason) });
      expect(await session.screen.evaluate<string[]>('window.heard')).toEqual([]);
    }
  });

  it('clicks the element at the point in a frame inside a form with a control named matches', async () => {
    expect(await heard('/form-named-matches', (frame) => frame.getByRole('button', 'Left').click())).toEqual(['Left']);
  });

  it('refuses to click inside a frame a motion path turns, where no point maps to one on screen', async () => {
    await expect(heard('/motion-path-turned', (frame) => frame.getByRole('button', 'Left').click({ timeout: 1000 }))).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it.each(['/turned-y', '/turned-x', '/turned-y-twice'])('clicks and taps a position in a frame %s turns about an axis in its plane with no perspective, which draws it flat and narrower', async (route) => {
    expect(await heard(route, (frame) => frame.getByRole('button', 'Left').click({ timeout: 2000 }))).toEqual(['Left']);
    expect(await heard(route, (frame) => frame.getByRole('button', 'Right').tap({ position: { x: 2, y: 2 }, timeout: 2000 }))).toEqual(['Right']);
  });

  it('refuses to click inside a frame a box that keeps its children in 3D turns along with it, which a grouping property may flatten', async () => {
    await expect(heard('/turned-y-grouped', (frame) => frame.getByRole('button', 'Left').click({ timeout: 1000 }))).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('refuses to click inside a frame turned about an axis in its plane under an ancestor perspective, which draws it tilted', async () => {
    await expect(heard('/turned-y-in-perspective', (frame) => frame.getByRole('button', 'Left').click({ timeout: 1000 }))).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('reads an element a scaled frame with a fractional width clips at the edge the frame draws', async () => {
    await using session = await host.create();
    await session.screen.navigate('/fractional-scaled');
    expect((await session.screen.frameLocator('iframe').getByRole('button', 'Wide').boundingBox())?.width).toBeCloseTo(201, 2);
  });

  it('taps a position in a mirrored frame from the drawn corner of the element inside its border', async () => {
    expect(await heard('/bordered-mirrored', (frame) => frame.getByRole('button', 'Bordered').tap({ position: { x: 2, y: 2 } }))).toEqual(['Padding']);
  });

  it('taps a position on an element a nested frame clips, inside a mirrored frame, from the drawn corner of the whole element', async () => {
    // The button's left 40 pixels lie outside the nested frame: mirrored, its right edge is drawn first, so 20 drawn pixels in is 80 of its own.
    expect(await heard('/nested-clipped-mirrored', (frame) => frame.frameLocator('iframe').getByRole('button', 'Clipped').tap({ position: { x: 20, y: 5 }, timeout: 2000 }))).toEqual(['80']);
  });

  it('taps a position on an element a nested frame clips on its far side, inside a mirrored frame, from the drawn corner of the whole element', async () => {
    // The button's right 60 pixels lie outside the nested frame, where its drawn corner is: 80 drawn pixels in is 20 of its own.
    expect(await heard('/far-clipped-mirrored', (frame) => frame.frameLocator('iframe').getByRole('button', 'Clipped').tap({ position: { x: 80, y: 5 }, timeout: 2000 }))).toEqual(['20']);
  });

  it('taps a position on an element of a nested frame inside a mirrored frame inside the wider border drawn first', async () => {
    expect(await heard('/nested-bordered-mirrored', (frame) => frame.frameLocator('iframe').getByRole('button', 'Bordered').tap({ position: { x: 2, y: 2 }, timeout: 2000 }))).toEqual(['Padding']);
  });

  it.each(['/unequal-borders-mirrored-x', '/unequal-borders-mirrored-y'])('taps a position in a mirrored frame inside the border drawn first when the far border is wider (%s)', async (path) => {
    expect(await heard(path, (frame) => frame.getByRole('button', 'Bordered').tap({ position: { x: 2, y: 2 } }))).toEqual(['Padding']);
  });

  it.each(['/scaled-borders-mirrored-x', '/scaled-even-borders-mirrored-x', '/scaled-borders-mirrored-y'])('taps a position in a mirrored frame inside the border drawn first on an element its own transform scales (%s)', async (path) => {
    expect(await heard(path, (frame) => frame.getByRole('button', 'Bordered').tap({ position: { x: 2, y: 2 } }))).toEqual(['Padding']);
  });

  it.each(['/self-mirrored-borders-x', '/self-mirrored-borders-y'])('taps a position in a mirrored frame inside the border drawn first on an element its own transform mirrors back (%s)', async (path) => {
    expect(await heard(path, (frame) => frame.getByRole('button', 'Bordered').tap({ position: { x: 2, y: 2 } }))).toEqual(['Padding']);
  });

  it('taps a position in a mirrored frame inside the border drawn first on an inline link whose own transform the browser does not draw', async () => {
    expect(await heard('/inline-link-mirrored', (frame) => frame.getByRole('link', 'Link text').tap({ position: { x: 2, y: 5 } }))).toEqual(['Padding']);
  });

  it('refuses a tap at a position inside a turned frame, where no box says where the element shows', async () => {
    await expect(heard('/turned', (frame) => frame.getByRole('button', 'Left').tap({ position: { x: 5, y: 5 }, timeout: 1000 }))).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    await using session = await host.create();
    await session.screen.navigate('/turned');
    expect(await session.screen.frameLocator('iframe').getByRole('button', 'Left').boundingBox()).toBeNull();
  });

  it('taps a position in a frame a perspective leaves flat, and refuses one in a frame tilted under a perspective', async () => {
    expect(await heard('/flat-perspective', (frame) => frame.getByRole('button', 'Right').tap({ position: { x: 5, y: 5 } }))).toEqual(['Right']);
    await expect(heard('/tilted-perspective', (frame) => frame.getByRole('button', 'Left').tap({ position: { x: 5, y: 5 }, timeout: 1000 }))).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
  });

  it('refuses to click inside a rotated frame, where no point maps to one on screen', async () => {
    await expect(heard('/rotated', (frame) => frame.getByRole('button', 'Left').click({ timeout: 1000 }))).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('rotates, skews, or tilts the frame'),
    });
  });
});

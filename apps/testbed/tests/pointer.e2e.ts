import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { boxOf, centerOf, failure } from './helpers.ts';

test('screen.tapAt taps a viewport point with no node behind it', async ({ screen }) => {
  await screen.navigate('/pointer');

  const box = await boxOf(screen.getByRole('image', 'Pointer pad'));
  await screen.tapAt({ x: box.x + 40, y: box.y + 30 });

  await expect(screen.getByLabel('Pad state')).toHaveText('tapped at 40,30');
});

test('locator.tap({ position }) taps at an offset of the node', async ({ screen }) => {
  await screen.navigate('/pointer');
  const pad = screen.getByRole('image', 'Pointer pad');

  await pad.tap({ position: { x: 300, y: 10 } });
  await expect(screen.getByLabel('Pad state')).toHaveText('tapped at 300,10');

  await pad.click({ position: { x: 0, y: 0 } });
  await expect(screen.getByLabel('Pad state')).toHaveText('tapped at 0,0');
});

test('a position tap on a node the engine cannot bring into view fails as the engine reports', async ({ screen }) => {
  await screen.navigate('/pointer');

  expect(
    await failure(() => screen.getByLabel('Hidden pad').tap({ position: { x: 1, y: 1 }, timeout: 1_000 })),
  ).toHaveProperty('code', 'ACTION_FAILED');
});

test('screen.swipe({ from, to }) moves the pointer along the path', async ({ screen }) => {
  await screen.navigate('/pointer');

  const box = await boxOf(screen.getByRole('image', 'Pointer pad'));
  await screen.swipe({ from: { x: box.x + 10, y: box.y + 20 }, to: { x: box.x + 250, y: box.y + 20 } });

  await expect(screen.getByLabel('Pad state')).toHaveText('swiped from 10,20 to 250,20');
});

test('screen.tapAt and screen.swipe take percentages of the viewport', { platforms: ['web'] }, async ({ context, screen }) => {
  await context.setViewport({ width: 1000, height: 800 });
  await screen.navigate('/pointer');
  const box = await boxOf(screen.getByRole('image', 'Pointer pad'));
  const onPad = (x: number, y: number) => `${Math.round(x - box.x)},${Math.round(y - box.y)}`;

  await screen.tapAt({ x: '10%', y: '25%' });
  await expect(screen.getByLabel('Pad state')).toHaveText(`tapped at ${onPad(100, 200)}`);

  await screen.swipe({ from: { x: '10%', y: '25%' }, to: { x: '30%', y: 200 } });
  await expect(screen.getByLabel('Pad state')).toHaveText(`swiped from ${onPad(100, 200)} to ${onPad(300, 200)}`);
});

test('a path swipe drags and drops on the board', async ({ screen }) => {
  await screen.navigate('/board');

  const card = centerOf(await boxOf(screen.getByText('Design review', { exact: true })));
  const done = centerOf(await boxOf(screen.getByLabel('Done column')));
  await screen.swipe({ from: card, to: done });

  await expect(screen.getByLabel('Board state')).toHaveText('Design review is done');
});

test.describe('raw pointer input', { platforms: ['web'] }, () => {
  test('raw mouse input drags along the pad', async ({ screen }) => {
    await screen.navigate('/pointer');
    const box = await boxOf(screen.getByRole('image', 'Pointer pad'));

    await screen.mouse.move(box.x + 10, box.y + 20);
    await screen.mouse.down();
    await screen.mouse.move(box.x + 150, box.y + 20);
    await screen.mouse.up();
    await expect(screen.getByLabel('Pad state')).toHaveText('swiped from 10,20 to 150,20');
  });
});

test('screen.doubleTapAt edits a label beneath a sibling SVG', { platforms: ['web'] }, async ({ screen }) => {
  await screen.navigate('/pointer');
  const label = screen.getByRole('textbox', 'Edit label');
  const point = centerOf(await boxOf(label));
  const hit = await screen.evaluate(({ x, y }: { x: number; y: number }) => {
    const node = document.querySelector<HTMLElement>('#diagram-node')!;
    node.dataset['events'] = '';
    for (const type of ['mousedown', 'mouseup', 'click', 'dblclick'] as const) {
      node.addEventListener(type, (event) => {
        node.dataset['events'] += `${event.type}|${event.isTrusted}|${event.button}|${event.detail}|${event.clientX},${event.clientY};`;
      });
    }
    const target = document.elementFromPoint(x, y);
    return { tag: target?.localName ?? null, node: target?.closest('#diagram-node')?.id ?? null };
  }, { x: point.x, y: point.y });
  expect(hit).toEqual({ tag: 'path', node: 'diagram-node' });
  await screen.doubleTapAt(point);
  const events = await screen.evaluate(() => document.querySelector<HTMLElement>('#diagram-node')!.dataset['events'] ?? '');
  const at = `${Math.round(point.x)},${Math.round(point.y)}`;
  expect(events).toBe(
    `mousedown|true|0|1|${at};mouseup|true|0|1|${at};click|true|0|1|${at};` +
    `mousedown|true|0|2|${at};mouseup|true|0|2|${at};click|true|0|2|${at};dblclick|true|0|2|${at};`,
  );
  await label.fill('Renamed');
  await expect(label).toHaveValue('Renamed');
});

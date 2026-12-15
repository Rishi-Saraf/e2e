import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from './helpers.ts';

test('hover reveals the card menu action', async ({ screen }) => {
  await screen.navigate('/board');

  await screen.getByText('Card actions', { exact: true }).hover();
  await screen.getByRole('button', 'Archive card').tap();

  await expect(screen.getByLabel('Board state')).toHaveText('Design review is archived');
});

test('setInputFiles resolves paths from the project root', async ({ screen }) => {
  await screen.navigate('/board');

  await screen.getByLabel('Attachment').setInputFiles('fixtures/attachment.txt');

  await expect(screen.getByLabel('Attachment state')).toHaveText('attachment.txt');
});

test('dragging the card marks it done', async ({ screen }) => {
  await screen.navigate('/board');

  await screen.getByText('Design review', { exact: true }).dragTo(screen.getByLabel('Done column'));

  await expect(screen.getByLabel('Board state')).toHaveText('Design review is done');
});

test('dragging a card the app sorts by pointer moves it', async ({ screen }) => {
  await screen.navigate('/board');

  await screen.getByRole('link', 'Sprint retro').dragTo(screen.getByLabel('Done column'));

  await expect(screen.getByLabel('Sorted state')).toHaveText('Sprint retro is done');
});

/** A drop zone that reports in `Drop state` what was dropped on it. */
const zone = (style: string) =>
  `<div id=zone aria-label="Drop zone" style="${style}" ondragover="event.preventDefault()" ondrop="event.preventDefault(); document.querySelector('#state').textContent = 'dropped'">Drop here</div>`;

test('dragTo drops on a zone in view when the dragged element straddles the bottom of the viewport', async ({ screen }) => {
  await screen.navigate(
    content(`
      <p id=state aria-label="Drop state" style="position: fixed; right: 20px; top: 20px">waiting</p>
      ${zone('position: absolute; top: calc(50vh + 40px); left: 20px; width: 200px; height: 100px; border: 1px solid')}
      <div id=card draggable=true style="position: absolute; top: calc(100vh - 30px); left: 20px; width: 200px; height: 60px; background: tan">Card</div>
      <div style="position: absolute; top: 200vh; height: 1px; width: 1px"></div>
    `),
  );

  await screen.getByText('Card', { exact: true }).dragTo(screen.getByLabel('Drop zone'));

  await expect(screen.getByLabel('Drop state')).toHaveText('dropped');
});

test('dragTo drops on a zone that shows only while the pointer is over the dragged element', async ({ screen }) => {
  await screen.navigate(
    content(`
      <style>
        #zone { visibility: hidden; }
        #card:hover + #zone, #zone:hover { visibility: visible; }
      </style>
      <p id=state aria-label="Drop state">waiting</p>
      <div id=card draggable=true style="width: 200px; height: 60px; background: tan">Card</div>
      ${zone('width: 200px; height: 100px; border: 1px solid')}
    `),
  );

  await screen.getByText('Card', { exact: true }).dragTo(screen.getByLabel('Drop zone'));

  await expect(screen.getByLabel('Drop state')).toHaveText('dropped');
});

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('observes the first navigation response', { platforms: ['web'], tags: ['network'] }, async ({ context, screen }) => {
  const [response] = await Promise.all([
    context.waitForResponse('**/network'),
    screen.navigate('/network'),
  ]);
  expect(response.url).toMatch(/\/network$/);
  expect(response.status).toBe(200);
  expect(response).toBeOK();
  expect(response.headers['content-type']).toContain('text/html');
  expect(await response.text()).toContain('<title>Network</title>');
  await expect(screen.getByRole('heading', 'Network')).toBeVisible();
});

test('calls the API at a path joined onto app.baseUrl', { tags: ['network'] }, async ({ app }) => {
  const response = await fetch(`${app.baseUrl}/api/users`);
  expect(response.status).toBe(200);
  expect(await response.json()).toHaveLength(3);
});

test('calls the API through the request fixture', { tags: ['network'] }, async ({ request }) => {
  const response = await request.get('/api/users');
  expect(response.status).toBe(200);
  expect(response).toBeOK();
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(await response.json()).toEqual([{ name: 'Ada' }, { name: 'Grace' }, { name: 'Margaret' }]);
  const missing = await request.get('/api/missing');
  expect(missing.status).toBe(404);
  expect(missing).not.toBeOK();
});

test.describe('network', { platforms: ['web'], tags: ['network'] }, () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/network');
  });

  test('loads users from the real API', async ({ screen, context }) => {
    const [response] = await Promise.all([
      context.waitForResponse('**/api/users'),
      screen.getByRole('button', 'Load users').tap(),
    ]);
    expect(response.status).toBe(200);
    expect(await response.json<{ name: string }[]>()).toEqual([
      { name: 'Ada' },
      { name: 'Grace' },
      { name: 'Margaret' },
    ]);
    await expect(screen.getByRole('status', 'Network state')).toHaveText('loaded 3');
    await expect(screen.getByText('Grace')).toBeVisible();
  });

  test('evaluate inspects live page state', async ({ screen }) => {
    await screen.getByRole('button', 'Load users').tap();
    await expect(screen.getByRole('status', 'Network state')).toHaveText('loaded 3');
    const names = await screen.evaluate(() =>
      Array.from(document.querySelectorAll('#users li')).map((item) => item.textContent),
    );
    expect(names).toEqual(['Ada', 'Grace', 'Margaret']);
  });
});

import { test as base } from '@e2e-dev/web';
import { credentials, describe, expect, unique } from 'e2e';

const test = base.extend<{ signedIn: { runId: string } }>({
  signedIn: async ({ app, context, request, screen }, use) => {
    const runId = String(Date.now());
    await app.open();
    await screen.getByLabel('Email').fill(credentials.user('demo').username);
    await screen.getByLabel('Password').fill(credentials.user('demo').password);
    await screen.getByRole('button', 'Sign in').tap();
    await screen.getByRole('heading', 'Tasks').waitFor();
    try {
      await use({ runId });
    } finally {
      const cookie = (await context.cookies('/api/tasks')).map((c) => `${c.name}=${c.value}`).join('; ');
      const cleaned = await request.delete(`/api/tasks?prefix=${runId}`, {
        ...(cookie ? { headers: { cookie } } : {}),
        redirect: 'manual',
      });
      expect(cleaned).toBeOK();
    }
  },
});

describe('Tasks', () => {
  test('deletes the second task without affecting the first', async ({ signedIn, agent, screen }) => {
    const first = `${signedIn.runId} First task`;
    const second = `${signedIn.runId} Second task`;

    await agent.act('Add two tasks named {first} and {second}', {
      params: { first: unique(first), second: unique(second) },
    });
    await screen.getByText(second).waitFor();

    await agent.act('Delete the task named {title}', { params: { title: unique(second) } });

    await expect(screen.getByText(second)).toBeHidden();
    await expect(screen.getByText(first)).toBeVisible();
  });
});

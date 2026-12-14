/** Record and replay an agent's actions from a launched core context. */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import type { Context } from '@e2e-dev/core';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
import { scripted, shop } from '../helpers/core-shop.ts';
import { useCoreLaunches } from '../helpers/core-launches.ts';

describe('e2e/core', { timeout: 60_000 }, () => {
  const { host, projectDir } = useCoreLaunches();

  describe('context.agent', () => {
    it('records a flow under its context name and replays it with no model', async () => {
      const brain = scripted();
      const cacheDir = path.join(projectDir(), 'cache');
      const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, agents: { default: { executor: brain } }, cache: { dir: cacheDir, mode: 'read-write' } });
      for (const round of [1, 2]) {
        const session = await opened.create({ name: 'checkout' });
        await session.screen.navigate('/');
        const { agent } = session;
        const result = await agent.act('checkout with the coupon');
        expect(await session.screen.getByRole('checkbox').isChecked()).toBe(true);
        // A check after the step confirms its recording.
        await session.screen.getByRole('status', 'Paid').waitFor();
        expect(result.cache?.mode).toBe(round === 1 ? 'missed' : 'self-finalized');
        await session.close();
        expect(brain.calls).toBe(1);
      }
      expect(readdirSync(cacheDir, { recursive: true }).filter((file) => String(file).endsWith('.json'))).toHaveLength(1);
    });

    it('replays a recording another host made, since a host\'s token is not part of the key', async () => {
      const brain = scripted();
      const cacheDir = path.join(projectDir(), 'cache');
      for (const round of [1, 2]) {
        const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, agents: { default: { executor: brain } }, cache: { dir: cacheDir, mode: 'read-write' } });
        await using session = await opened.create({ name: 'checkout' });
        await session.screen.navigate('/');
        const { agent } = session;
        const result = await agent.act('checkout with the coupon');
        await session.screen.getByRole('status', 'Paid').waitFor();
        expect(result.cache?.mode).toBe(round === 1 ? 'missed' : 'self-finalized');
        await opened.close();
      }
      expect(brain.calls).toBe(1);
      const entry = readdirSync(cacheDir, { recursive: true }).find((file) => String(file).endsWith('.json'));
      expect(readFileSync(path.join(cacheDir, String(entry)), 'utf8')).toMatch(/"targetId":\s*"fake"/);
    });

    it('keeps a confirmed recording when the sibling closes after a failure the program caught', async () => {
      const brain = scripted();
      const cacheDir = path.join(projectDir(), 'cache');
      const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, agents: { default: { executor: brain } }, cache: { dir: cacheDir, mode: 'read-write' } });
      const session = await opened.create({ name: 'checkout' });
      await session.screen.navigate('/');
      const { agent } = session;
      await agent.act('checkout with the coupon');
      await session.screen.getByRole('button', 'Pay now').waitFor();
      await expect(session.screen.getByRole('button', 'Missing').waitFor({ timeout: 100 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      await opened.close();
      await session.close();
      expect(readdirSync(cacheDir, { recursive: true }).filter((file) => String(file).endsWith('.json'))).toHaveLength(1);
    });

    it('drops only what a caught agent failure found unconfirmed, and evicts nothing when a session closes before its check', async () => {
      const brain = scripted();
      const flaky: StepExecutor = {
        name: 'scripted', version: '1',
        runStep: async (context) => context.step.instruction.startsWith('find')
          ? { status: 'failed' as const, summary: 'there is no sale' }
          : brain.runStep(context),
      };
      const cacheDir = path.join(projectDir(), 'cache');
      const recordings = () => readdirSync(cacheDir, { recursive: true }).filter((file) => String(file).endsWith('.json'));
      const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, agents: { default: { executor: flaky } }, cache: { dir: cacheDir, mode: 'read-write' } });
      const round = async (steps: (agent: Context['agent'], session: Context) => Promise<void>, name = 'checkout') => {
        const session = await opened.create({ name });
        await session.screen.navigate('/');
        await steps(session.agent, session);
        await session.close();
      };
      const fails = (agent: Context['agent']) => expect(agent.act('find the sale')).rejects.toMatchObject({ code: 'ACTION_FAILED' });

      // A recording made after a failure the program caught is confirmed by the check after it.
      await round(async (agent, session) => {
        await fails(agent);
        expect((await agent.act('checkout with the coupon')).cache?.mode).toBe('missed');
        await session.screen.getByRole('button', 'Pay now').waitFor();
      });
      expect(recordings()).toHaveLength(1);
      // A session that closes between a replay and its check leaves the recording alone.
      await round(async (agent) => {
        expect((await agent.act('checkout with the coupon')).cache?.mode).toBe('self-finalized');
      });
      expect(recordings()).toHaveLength(1);
      // So does a replay that a check confirms after a failure.
      await round(async (agent, session) => {
        await fails(agent);
        expect((await agent.act('checkout with the coupon')).cache?.mode).toBe('self-finalized');
        await session.screen.getByRole('button', 'Pay now').waitFor();
      });
      expect(recordings()).toHaveLength(1);
      // A recording still unconfirmed when a step fails is dropped, whatever passes later.
      await round(async (agent, session) => {
        expect((await agent.act('checkout with the coupon')).cache?.mode).toBe('missed');
        await fails(agent);
        await session.screen.getByRole('button', 'Pay now').waitFor();
      }, 'again');
      expect(recordings()).toHaveLength(1);
      expect(brain.calls).toBe(2);
    });

    it('rejects removed act options and runs a named agent without a default model', async () => {
      const context = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, agents: { checkout: { executor: scripted() } } });
      await context.screen.navigate('/');
      await expect(context.agent.act('checkout', { agent: 'checkout', cacheKey: 'old' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(context.agent.act('checkout', { agent: 'checkout', cache: false } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect((await context.agent.act('checkout', { agent: 'checkout' })).cache).toBeUndefined();
      await expect(context.agent.act('anything')).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    });
  });
});

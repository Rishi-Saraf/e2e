/** Public project tools called and replayed from a launched core context. */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { aroundEach, describe, expect, it } from 'vitest';
import type { StepExecutor, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import { createProjectTools, defineTool, getToolContext } from '@e2e-dev/core/agent';
import { unique } from '@e2e-dev/core/lib/params';
import type { AgentParams, AgentTool, ModelInstance } from '@e2e-dev/core/lib/types';
import { jsonSchema } from 'ai';
import { z } from 'zod';
import type { Context } from '@e2e-dev/core';
import { createFakeEngine, FAKE_APP, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { gate } from '../helpers/gate.ts';
import { installFakeLoopModel, nodeIdFor } from '../helpers/fake-loop-model.ts';
import { scripted, shop } from '../helpers/core-shop.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';
import { withAcceleratedClock } from '../helpers/accelerated-clock.ts';
import { useCoreLaunches } from '../helpers/core-launches.ts';

describe('e2e/core', { timeout: 60_000 }, () => {
  const { host, projectDir } = useCoreLaunches();
  aroundEach(withAcceleratedClock);

  describe('context.agent', () => {
    describe('project tools on a cached run', () => {
      type Tools = Record<string, ReturnType<typeof defineTool>>;
      /** One model turn of the checkout: add to cart, a tool call, or check the coupon and pay (two actions). */
      type Turn = 'add' | 'pay' | { readonly toolName: string; readonly input: Record<string, unknown> };

      const lookup = (execute: (item: string) => unknown, schema: z.ZodType<{ item: string }> = z.object({ item: z.string() })) =>
        defineTool({ inputSchema: schema, execute: async ({ item }: { item: string }) => execute(item) }, { mutates: false });
      const lookupBook: Turn = { toolName: 'lookup_item', input: { item: 'book' } };

      /**
       * Runs `instruction` `rounds` times on one cache, each round in a new
       * session of one host on `engine`, with `tools(round)` as the agent's
       * tools and `model` answering. `before(round)` runs first, and `done`
       * waits for the step's effect, which confirms its recording. Returns
       * each round's result and the cache files as they stood after it.
       */
      const rounds = async (options: {
        readonly engine: FakeEngineHandle['engine'];
        readonly model: ModelInstance;
        readonly tools: (round: number) => Tools;
        readonly instruction: string;
        readonly done: (session: Context) => Promise<unknown>;
        readonly rounds?: number;
        readonly before?: (round: number) => void;
        /** The secrets each round's host is launched with. */
        readonly secrets?: (round: number) => Record<string, string> | undefined;
        readonly strictFrom?: number;
        readonly cache?: boolean;
        readonly maxSteps?: number;
        readonly params?: (round: number) => AgentParams;
      }) => {
        const cacheDir = path.join(projectDir(), 'cache');
        const results = [];
        const stored: string[] = [];
        for (let round = 1; round <= (options.rounds ?? 2); round += 1) {
          options.before?.(round);
          const roundSecrets = options.secrets?.(round);
          const strict = options.strictFrom !== undefined && round >= options.strictFrom;
          const opened = await host(options.engine, {
            app: FAKE_APP, secrets: roundSecrets,
            agents: { default: {
              model: options.model,
              tools: options.tools(round),
              ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
            } },
            cache: options.cache === false ? 'off' : { dir: cacheDir, mode: 'read-write', strict },
          });
          const session = await opened.create({ name: 'step' });
          await session.screen.navigate('/');
          const params = options.params?.(round);
          results.push(await session.agent.act(options.instruction, params === undefined ? undefined : { params }));
          await options.done(session);
          await session.close();
          await opened.close();
          if (options.cache !== false) stored.push(readdirSync(cacheDir).filter((file) => file.endsWith('.json')).map((file) => readFileSync(path.join(cacheDir, file), 'utf8')).join('\n'));
        }
        return { results, stored };
      };

      /**
       * Checks out of the shop `rounds` times on one cache, with
       * `tools(round)` as the agent's tools. The model plays `turns`; after a
       * hand-off it resumes where the replay says it stopped. Returns the
       * cache files as they stood after each round.
       */
      const checkout = async (
        turns: readonly Turn[] | ((round: number) => readonly Turn[]),
        tools: (round: number) => Tools,
        options: Pick<Parameters<typeof rounds>[0], 'secrets' | 'rounds' | 'strictFrom' | 'cache' | 'maxSteps' | 'params'> = {},
      ) => {
        const prompts: string[] = [];
        let round = 1;
        const turnAt = (position: number): Turn | undefined => {
          let start = 0;
          for (const turn of typeof turns === 'function' ? turns(round) : turns) {
            if (start >= position) return turn;
            start += turn === 'pay' ? 2 : 1;
          }
          return undefined;
        };
        const model = installFakeLoopModel((call) => {
          prompts.push(call.prompt);
          const replayed = Number(/Replay stopped \([^)]*\) after (\d+) of/u.exec(call.prompt)?.[1] ?? 0);
          const turn = turnAt(replayed + call.toolResults.length);
          const screen = [call.prompt, ...call.toolResults].join('\n');
          if (turn === undefined) return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'paid' } }];
          if (turn === 'add') return [{ toolName: 'tap', input: { target: nodeIdFor(screen, /button "Add to cart"/) } }];
          if (turn === 'pay') {
            return [
              { toolName: 'check', input: { target: nodeIdFor(screen, /checkbox "Apply coupon SAVE10"/), checked: true } },
              { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Pay now"/) } },
            ];
          }
          return [turn];
        });
        const { results, stored } = await rounds({
          engine: createFakeEngine({ scene: shop }).engine,
          model,
          tools,
          instruction: 'check out',
          done: (session) => session.screen.getByRole('status', 'Paid').waitFor(),
          before: (next) => {
            round = next;
          },
          ...options,
        });
        return { results, prompts, stored };
      };

      it('checks out again with no model calls when its read-only tools return what they did before, on the input they had', async () => {
        const runs: string[] = [];
        const tools = {
          check_ready: defineTool({
            inputSchema: z.object({}),
            execute: async (_input, options) => {
              await getToolContext(options).observe();
              runs.push('check_ready');
              // A `__proto__` key in data a tool parsed stays data.
              return JSON.parse('{"__proto__":{"admin":true}}');
            },
          }, { mutates: false }),
          lookup_item: defineTool({
            inputSchema: z.object({ item: z.string(), tags: z.array(z.string()) }),
            execute: async (input) => {
              runs.push(`lookup_item ${JSON.stringify(input)}`);
              // The recording keeps the input the tool was called with, not what execute did to it.
              input.item = 'changed-by-execute';
              return { stock: 3, description: 'x'.repeat(10_000) };
            },
          }, { mutates: false }),
        };
        const { results } = await checkout([{ toolName: 'check_ready', input: {} }, { toolName: 'lookup_item', input: { item: 'book', tags: ['new'] } }, 'add', 'pay'], () => tools);
        expect(results).toMatchObject([
          { cache: { mode: 'missed' } },
          { modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 5, totalActions: 5 } },
        ]);
        const looked = 'lookup_item {"item":"book","tags":["new"]}';
        expect(runs).toEqual(['check_ready', looked, 'check_ready', looked]);
        expect(Object.prototype).not.toHaveProperty('admin');
      });

      it('replays a read-only tool call that returns nothing under cache.strict', async () => {
        const checkReady = defineTool({ inputSchema: z.object({}), execute: async () => undefined }, { mutates: false });
        const { results } = await checkout(['add', { toolName: 'check_ready', input: {} }, 'pay'], () => ({ check_ready: checkReady }), { strictFrom: 2 });
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 4, totalActions: 4 } });
      });

      it('replays a call to a tool whose JSON schema has a validate function', async () => {
        const validated = defineTool({
          inputSchema: jsonSchema<{ item: string }>({ type: 'object', properties: { item: { type: 'string' } } }, {
            validate: (value) => (typeof value === 'object' && value !== null && 'item' in value && typeof value.item === 'string' ? { success: true, value: { item: value.item } } : { success: false, error: new Error('no item') }),
          }),
          execute: async () => ({ stock: 3 }),
        }, { mutates: false });
        const { results } = await checkout(['add', lookupBook, 'pay'], () => ({ lookup_item: validated }));
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 4, totalActions: 4 } });
      });

      it.each<[string, ReturnType<typeof defineTool>]>([
        ['a tool whose JSON schema has no runtime validator', defineTool({ inputSchema: jsonSchema<{ item: string }>({ type: 'object', properties: { item: { type: 'string' } } }), execute: async () => ({ stock: 3 }) }, { mutates: false })],
        ['a tool that decides per call whether to ask for approval', defineTool({ inputSchema: z.object({ item: z.string() }), needsApproval: async () => false, execute: async () => ({ stock: 3 }) }, { mutates: false })],
        ['a tool that rewrites its result for the model', defineTool({ inputSchema: z.object({ item: z.string() }), toModelOutput: () => ({ type: 'text', value: 'in stock' }), execute: async () => ({ stock: 3 }) }, { mutates: false })],
      ])('hands every later checkout to the model at a call to %s, and keeps the entry as it is', async (_label, tool) => {
        const { results, stored } = await checkout(['add', lookupBook, 'pay'], () => ({ lookup_item: tool }), { rounds: 3 });
        expect(results.map((result) => result.cache)).toMatchObject([
          { mode: 'missed' },
          { reason: 'gap', replayedActions: 1, totalActions: 2 },
          { reason: 'gap', replayedActions: 1, totalActions: 2 },
        ]);
        expect(results[1]?.modelCalls).toBeGreaterThan(0);
        expect(stored[1]).toBe(stored[0]);
        expect(stored[2]).toBe(stored[0]);
      });

      it('hands the checkout to the model at a read-only tool that returns something else, and records what it returned this time', async () => {
        let code = '';
        const readCode = defineTool({ inputSchema: z.object({}), execute: async () => ({ code, receivedAt: code }) }, { mutates: false });
        const { results, stored } = await checkout(['add', { toolName: 'read_code', input: {} }, 'pay'], (round) => {
          code = `code ${String(round)}`;
          return { read_code: readCode };
        }, { rounds: 3 });
        expect(results.map((result) => result.cache)).toMatchObject([
          { mode: 'missed' },
          { reason: 'gap', replayedActions: 2, totalActions: 4 },
          { reason: 'gap', replayedActions: 2, totalActions: 4 },
        ]);
        expect(stored[1]).not.toBe(stored[0]);
        expect(stored[2]).not.toBe(stored[1]);
      });

      it.each([
        ['returns other data', (round: number) => ({ code: `code ${String(round)}` }), 'the read-only tool "read_code" returned other data than it recorded'],
        ['throws', (round: number) => {
          if (round === 2) throw new Error('the inbox is down');
          return { code: 'code 1' };
        }, 'the read-only tool "read_code" threw when the replay ran it again'],
        ['returns what no cache can store', (round: number) => (round === 2 ? { code: 1n } : { code: 'code 1' }), 'the read-only tool "read_code" no longer replays'],
      ])('fails the checkout under cache.strict with REPLAY_MISSING naming a read-only tool that %s', async (_label, read, message) => {
        let round = 0;
        const readCode = defineTool({ inputSchema: z.object({}), execute: async () => read(round) }, { mutates: false });
        const run = checkout(['add', { toolName: 'read_code', input: {} }, 'pay'], (next) => {
          round = next;
          return { read_code: readCode };
        }, { strictFrom: 2 });
        await expect(run).rejects.toMatchObject({ code: 'REPLAY_MISSING', message: expect.stringContaining(message) });
        await expect(run).rejects.not.toThrow('params');
        await expect(run).rejects.not.toThrow('the inbox is down');
      });

      const items = z.object({ items: z.array(z.string()) });
      it.each<[string, z.ZodType<unknown>, (input: unknown) => string, Turn]>([
        ['something no cache can store', z.object({ item: z.string() }).transform(({ item }) => ({ item, label: () => item.toUpperCase() })), (input) => (input as { label: () => string }).label(), lookupBook],
        ['an input with a property set to undefined', z.object({ item: z.string() }).transform(({ item }) => ({ item, note: undefined })), (input) => JSON.stringify(input), lookupBook],
        // A schema that throws is a schema that rejects: the call still runs.
        ['a value its own schema throws on', z.object({ item: z.string() }).transform(({ item }) => ({ item: new URL(item).hostname })), (input) => (input as { item: string }).item, { toolName: 'lookup_item', input: { item: 'https://e2e.com/book' } }],
        ['an input with -0', z.object({ item: z.string() }).transform(({ item }) => ({ item, offset: -0 })), (input) => String(Object.is((input as { offset: number }).offset, -0)), lookupBook],
        // Stored, the array would lose the property, yet parse back to the same input.
        ['an array with a named property', items.transform((input) => ({ items: Object.assign([...input.items], { first: input.items[0] }) })), (input) => (input as { items: { first: string } }).items.first, { toolName: 'lookup_item', input: { items: ['book'] } }],
      ])('runs a tool whose schema turns its input into %s live on every checkout', async (_label, schema, read, turn) => {
        const seen: string[] = [];
        const tool = defineTool({ inputSchema: schema, execute: async (input: unknown) => {
          seen.push(read(input));
          return { stock: 3 };
        } }, { mutates: false });
        const { results } = await checkout(['add', turn, 'pay'], () => ({ lookup_item: tool }));
        expect(results[1]?.cache).toMatchObject({ reason: 'gap', replayedActions: 1, totalActions: 2 });
        expect(seen).toHaveLength(2);
        expect(seen[1]).toBe(seen[0]);
      });

      it.each([
        ['input holds a configured secret', 'lookupS3cretValue9', (secret: string): [Tools, Turn] => [{ lookup: defineTool({ inputSchema: z.object({ token: z.string() }), execute: async () => ({ ready: true }) }, { mutates: false }) }, { toolName: 'lookup', input: { token: secret } }]],
        ['output holds a configured secret', 'lookupS3cretValue9', (secret: string): [Tools, Turn] => [{ lookup: defineTool({ inputSchema: z.object({}), execute: async () => ({ token: secret }) }, { mutates: false }) }, { toolName: 'lookup', input: {} }]],
        // JSON text escapes these, so only the raw value shows the secret.
        ['output holds a configured secret with a newline, a quote and a backslash', 'lookup\n"\\S3cretValue9', (secret: string): [Tools, Turn] => [{ lookup: defineTool({ inputSchema: z.object({}), execute: async () => ({ token: secret }) }, { mutates: false }) }, { toolName: 'lookup', input: {} }]],
        ['output holds a configured secret as a key', 'lookupS3cretValue9', (secret: string): [Tools, Turn] => [{ lookup: defineTool({ inputSchema: z.object({}), execute: async () => ({ [secret]: 'open' }) }, { mutates: false }) }, { toolName: 'lookup', input: {} }]],
      ])('never stores a tool call whose %s, and hands off there', async (_label, secret, setup) => {
        const [tools, turn] = setup(secret);
        const { results, stored } = await checkout(['add', turn, 'pay'], () => tools, { secrets: () => ({ tok: secret }) });
        expect(results[1]?.cache).toMatchObject({ reason: 'gap', replayedActions: 1, totalActions: 2 });
        expect(stored.join('\n')).not.toContain(secret);
        expect(stored.join('\n')).not.toContain(JSON.stringify(secret).slice(1, -1));
      });

      const codeCall = (box: string): Turn => ({ toolName: 'read_code', input: { box } });
      const missed = { mode: 'missed' };
      const goneAround = (next: number): readonly Turn[] => (next === 2 ? ['add', 'pay'] : ['add', codeCall('inbox'), 'pay']);

      // Each row: the model's turns by run, what the tool does on a run's input, the three runs' cache results, the runs each
      // call of the tool came in, and whether the second run kept the recording of the first.
      it.each<[string, (round: number) => readonly Turn[], (round: number, box: string) => 'ok' | 'throws' | 'uncacheable', readonly Record<string, unknown>[], number[], boolean]>([
        ['returns what no cache can store, and the model goes around it', goneAround, (round) => (round === 2 ? 'uncacheable' : 'ok'),
          [missed, { mode: 'agent-concluded', reason: 'gap', replayedActions: 1 }, { mode: 'agent-concluded', reason: 'gap', replayedActions: 1, totalActions: 2 }], [1, 2, 3], false],
        ['throws once after an action, and the model goes around it', goneAround, (round) => (round === 2 ? 'throws' : 'ok'),
          [missed, { mode: 'agent-concluded', reason: 'gap', replayedActions: 1 }, { mode: 'self-finalized' }], [1, 2, 3], true],
        ['throws once as the first action, and the model goes around it', (next) => (next === 2 ? ['add', 'pay'] : [codeCall('inbox'), 'add', 'pay']), (round) => (round === 2 ? 'throws' : 'ok'),
          [missed, { mode: 'missed', reason: 'gap' }, { mode: 'self-finalized' }], [1, 2, 3], true],
        ['throws, and again when the model calls it', () => ['add', codeCall('inbox'), 'pay'], (round) => (round === 2 ? 'throws' : 'ok'),
          [missed, { mode: 'agent-concluded', reason: 'gap', replayedActions: 1 }, { mode: 'agent-concluded', reason: 'gap', replayedActions: 1, totalActions: 2 }], [1, 2, 2, 3], false],
        ['throws on the recorded input, and the model calls it with a new one', (next) => ['add', codeCall(next === 1 ? 'old' : 'new'), 'pay'], (round, box) => (round >= 2 && box === 'old' ? 'throws' : 'ok'),
          [missed, { mode: 'agent-concluded', reason: 'gap', replayedActions: 1 }, { mode: 'self-finalized' }], [1, 2, 2, 3], false],
      ])('checks out on later runs when a read-only tool %s on a cached run', async (_label, turns, behaves, caches, calls, keeps) => {
        let round = 0;
        const ran: number[] = [];
        const tool = defineTool({
          inputSchema: z.object({ box: z.string() }),
          execute: async ({ box }) => {
            ran.push(round);
            const behavior = behaves(round, box);
            if (behavior === 'throws') throw new Error('the inbox is down');
            return behavior === 'uncacheable' ? { code: 1n } : { code: '481920' };
          },
        }, { mutates: false });
        const { results, stored } = await checkout(turns, (next) => {
          round = next;
          return { read_code: tool };
        }, { rounds: 3 });
        expect(results.map((result) => result.cache)).toMatchObject(caches);
        expect(ran).toEqual(calls);
        expect(stored[1] === stored[0]).toBe(keeps);
        if (results[2]?.cache?.mode === 'self-finalized') expect(results[2].modelCalls).toBe(0);
      });

      it('hands a mutating tool to the model, which the replay never runs', async () => {
        const runs: string[] = [];
        const seedCart = defineTool({ inputSchema: z.object({ item: z.string() }), execute: async ({ item }) => void runs.push(item) }, { mutates: true });
        const { results, prompts } = await checkout(['add', { toolName: 'seed_cart', input: { item: 'book' } }, 'pay'], () => ({ seed_cart: seedCart }));
        expect(results[1]?.cache).toMatchObject({ reason: 'gap', replayedActions: 1, totalActions: 2 });
        expect(runs).toEqual(['book', 'book']);
        // No read-only tool ran in the replay, so the notice says nothing of them.
        const handOff = prompts.find((prompt) => prompt.includes('Cached replay already performed'));
        expect(handOff).toBeDefined();
        expect(handOff).not.toContain('which returned this tool output');
      });

      it('replays a checkout that uses all of its maxSteps, with read-only tool calls besides', async () => {
        const checkReady = defineTool({ inputSchema: z.object({}), execute: async () => ({ ready: true }) }, { mutates: false });
        const { results } = await checkout(['add', { toolName: 'check_ready', input: {} }, 'pay'], () => ({ check_ready: checkReady }), { maxSteps: 3 });
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 4, totalActions: 4 } });
      });

      it('hands the checkout to the model at a read-only call whose input is too long to store', async () => {
        const { results } = await checkout(['add', { toolName: 'lookup_item', input: { item: 'x'.repeat(5_000) } }, 'pay'], () => ({ lookup_item: lookup(() => ({ stock: 3 })) }));
        expect(results[1]?.cache).toMatchObject({ reason: 'gap', replayedActions: 1, totalActions: 2 });
      });

      it('checks out again with no model calls when a tool input has a key the screen also shows as a label', async () => {
        const lookupCustomer = defineTool({ inputSchema: z.object({ email: z.string() }), execute: async () => ({ found: true }) }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          const screen = [call.prompt, ...call.toolResults].join('\n');
          if (call.toolResults.length === 0) return [{ toolName: 'lookup_customer', input: { email: 'ada@test' } }];
          if (call.toolResults.length === 1) return [{ toolName: 'tap', input: { target: nodeIdFor(screen, /button "Save"/) } }];
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'saved' } }];
        });
        const scene = (): ScriptedNode[] => {
          const status: ScriptedNode = { id: 'status', role: 'status', name: 'Status', text: 'Waiting' };
          return [
            { id: 'email-label', role: 'paragraph', name: '', text: 'email' },
            { id: 'save', role: 'button', name: 'Save', on: () => { status.text = 'Saved'; } },
            status,
          ];
        };
        const { results } = await rounds({ engine: createFakeEngine({ scene }).engine, model, tools: () => ({ lookup_customer: lookupCustomer }), instruction: 'look up ada@test and save', done: saved });
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 2, totalActions: 2 } });
      });

      it('never shows the model a secret a tool returned as a number', async () => {
        const read: string[] = [];
        const readPin = defineTool({
          inputSchema: z.object({}),
          execute: async () => ({ pin: 482910 }),
        }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          if (call.toolResults.length === 0) return [{ toolName: 'read_pin', input: {} }];
          read.push(...call.toolResults);
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'read' } }];
        });
        await rounds({
          engine: createFakeEngine({ scene: shop }).engine,
          model,
          tools: () => ({ read_pin: readPin }),
          instruction: 'read the PIN',
          done: async () => undefined,
          rounds: 1,
          cache: false,
          secrets: () => ({ pin: '482910' }),
        });
        expect(read.join('\n')).toContain('<secret:pin>');
        expect(read.join('\n')).not.toContain('482910');
      });

      it('keeps the checkout when the step fails after a read-only tool threw on the cached run', async () => {
        let inboxDown = false;
        const readCode = defineTool({
          inputSchema: z.object({}),
          execute: async () => {
            if (inboxDown) throw new Error('the inbox is down');
            return { code: '481920' };
          },
        }, { mutates: false });
        const cacheDir = path.join(projectDir(), 'cache');
        const entries = () => readdirSync(cacheDir).filter((file) => file.endsWith('.json'));
        const { stored } = await checkout(['add', { toolName: 'read_code', input: {} }, 'pay'], () => ({ read_code: readCode }), { rounds: 1 });
        expect(entries()).toHaveLength(1);

        inboxDown = true;
        const model = installFakeLoopModel(() => [{ toolName: 'complete_step', input: { status: 'failed', summary: 'no code arrived' } }]);
        const opened = await host(createFakeEngine({ scene: shop }).engine, {
          app: FAKE_APP, agents: { default: { model, tools: { read_code: readCode } } }, cache: { dir: cacheDir, mode: 'read-write' },
        });
        const session = await opened.create({ name: 'step' });
        await session.screen.navigate('/');
        const failed = session.agent.act('check out');
        await expect(failed).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('no code arrived') });
        await session.close();
        await opened.close();
        expect(entries().map((file) => readFileSync(path.join(cacheDir, file), 'utf8'))).toEqual(stored);
      });

      /** Round 2's tools when the recorded tool no longer runs as recorded; the model calls `find_item` once it is renamed. */
      const changed: [string, (round: number) => Tools, (round: number) => readonly Turn[]][] = [
        ['its schema no longer accepts the recorded input', (round) => ({
          lookup_item: lookup(() => ({ stock: 3 }), round === 2 ? z.object({ item: z.literal('pen') }) : z.object({ item: z.string() })),
        }), () => ['add', lookupBook, 'pay']],
        ['the tool now changes state', (round) => ({
          lookup_item: defineTool({ inputSchema: z.object({ item: z.string() }), execute: async () => ({ stock: 3 }) }, { mutates: round === 2 }),
        }), () => ['add', lookupBook, 'pay']],
        ['the tool was renamed', (round) => (round === 2 ? { find_item: lookup(() => ({ stock: 3 })) } : { lookup_item: lookup(() => ({ stock: 3 })) }),
          (round) => ['add', round === 2 ? { toolName: 'find_item', input: { item: 'book' } } : lookupBook, 'pay']],
        ['the tool is now offered on another platform only', (round) => ({
          lookup_item: defineTool({ inputSchema: z.object({ item: z.string() }), execute: async () => ({ stock: 3 }) }, { mutates: false, ...(round === 2 ? { platforms: ['ios'] } : {}) }),
        }), (round) => (round === 2 ? ['add', 'pay'] : ['add', lookupBook, 'pay'])],
      ];

      it.each(changed)('re-records the checkout when %s', async (_label, tools, turns) => {
        const { results, stored } = await checkout(turns, tools);
        expect(results[1]?.cache).toMatchObject({ mode: 'agent-concluded', reason: 'action-failed', replayedActions: 1, totalActions: 4 });
        expect(stored[1]).not.toBe(stored[0]);
      });

      it.each(changed)('fails the checkout as stale under cache.strict when %s', async (_label, tools, turns) => {
        await expect(checkout(turns, tools, { strictFrom: 2 })).rejects.toMatchObject({ code: 'REPLAY_STALE' });
      });

      it('runs a tool again with the unique() value of each run, in the keys of its input too', async () => {
        const accounts = (round: number) => `acct-${String(round)}${String(round)}${String(round)}`;
        const seen: string[] = [];
        const lookupAccount = defineTool({
          inputSchema: z.record(z.string(), z.literal(true)),
          execute: async (input) => {
            seen.push(...Object.keys(input));
            return { found: true };
          },
        }, { mutates: false });
        const { results } = await checkout((round) => [{ toolName: 'lookup_account', input: { [accounts(round)]: true } }, 'add', 'pay'], () => ({ lookup_account: lookupAccount }), {
          params: (round) => ({ account: unique(accounts(round)) }),
        });
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized' } });
        expect(seen).toEqual(['acct-111', 'acct-222']);
      });

      it('runs a tool live on every run when a number in its input spells the unique() value of the run', async () => {
        const ids = (round: number) => String(round).repeat(8);
        const seen: number[] = [];
        const lookupOrder = defineTool({
          inputSchema: z.object({ id: z.number() }),
          execute: async ({ id }) => {
            seen.push(id);
            return { found: true };
          },
        }, { mutates: false });
        const { results } = await checkout((round) => [{ toolName: 'lookup_order', input: { id: Number(ids(round)) } }, 'add', 'pay'], () => ({ lookup_order: lookupOrder }), {
          params: (round) => ({ id: unique(ids(round)) }),
        });
        expect(results[1]?.cache).toMatchObject({ mode: 'missed', reason: 'gap', totalActions: 1 });
        expect(seen).toEqual([11_111_111, 22_222_222]);
      });

      // A copy of each tool, as an executor that wraps the tools it is handed offers them.
      const copies = (tools: Readonly<Record<string, AgentTool>>) => Object.fromEntries(Object.entries(tools).map(([name, defined]) => [name, { ...defined }]));

      it.each<[string, (context: StepExecutorContext, own: AgentTool) => Readonly<Record<string, AgentTool>>, Record<string, unknown>, number]>([
        ['a tool of its own', (_context, own) => ({ own_lookup: own }), { mode: 'missed', reason: 'gap' }, 2],
        ['a copy of a read-only tool of the agent.act call', (context) => copies(context.step.tools ?? {}), { mode: 'self-finalized', replayedActions: 4, totalActions: 4 }, 1],
      ])('replays the checkout of a custom executor that offers %s through createProjectTools only as far as the replay can run that tool', async (_label, offer, cache, executorCalls) => {
        const seen: string[] = [];
        const stepLookup = lookup((item) => {
          seen.push(item);
          return { stock: 3 };
        });
        const brain = scripted();
        const executor: StepExecutor = {
          name: 'custom',
          tools: true,
          async runStep(context) {
            const [offered] = Object.values(createProjectTools(context, offer(context, lookup(() => ({ stock: 3 })))));
            // The AI SDK types a tool set's inputs as `never`; explore.test.ts calls one the same way.
            await offered?.execute?.({ item: 'book' } as never, { toolCallId: 'custom-1', messages: [] } as never);
            return brain.runStep(context);
          },
        };
        const cacheDir = path.join(projectDir(), 'cache');
        const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, agents: { default: { executor } }, cache: { dir: cacheDir, mode: 'read-write' } });
        const results = [];
        for (let round = 1; round <= 2; round += 1) {
          const session = await opened.create({ name: 'custom' });
          await session.screen.navigate('/');
          results.push(await session.agent.act('buy the book', { tools: { lookup_item: stepLookup } }));
          await session.screen.getByRole('status', 'Paid').waitFor();
          await session.close();
        }
        await opened.close();
        expect(results[1]?.cache).toMatchObject(cache);
        expect(brain.calls).toBe(executorCalls);
        // A replay that ran the call's tool ran it on the recorded input.
        if (executorCalls === 1) expect(seen).toEqual(['book', 'book']);
      });

      it('hands the next run to a custom executor that passed before a read-only check it started had ended', async () => {
        const brain = scripted();
        let release = () => {};
        const hanging = new Promise<void>((resolve) => {
          release = resolve;
        });
        const slowCheck = defineTool({ inputSchema: z.object({}), execute: async () => {
          await hanging;
          return { ready: true };
        } }, { mutates: false });
        const fastCheck = defineTool({ inputSchema: z.object({}), execute: async () => ({ ready: true }) }, { mutates: false });
        const executor: StepExecutor = {
          name: 'custom',
          tools: true,
          async runStep(context) {
            if (context.replayedPrefix === undefined) await brain.runStep(context);
            const offered = createProjectTools(context, copies(context.step.tools ?? {}));
            const options = { toolCallId: 'custom-1', messages: [] } as never;
            // Passes on the first check to answer, as an executor that races two of them does.
            await Promise.race([offered['slow_check']?.execute?.({} as never, options), offered['fast_check']?.execute?.({} as never, options)]);
            return { status: 'passed', summary: 'paid and checked' };
          },
        };
        const cacheDir = path.join(projectDir(), 'cache');
        const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, agents: { default: { executor } }, cache: { dir: cacheDir, mode: 'read-write' } });
        const results = [];
        for (let round = 1; round <= 2; round += 1) {
          const session = await opened.create({ name: 'custom' });
          await session.screen.navigate('/');
          results.push(await session.agent.act('buy the book and check it', { tools: { slow_check: slowCheck, fast_check: fastCheck } }));
          await session.screen.getByRole('status', 'Paid').waitFor();
          await session.close();
        }
        release();
        await opened.close();
        expect(results[1]?.cache).toMatchObject({ mode: 'agent-concluded', reason: 'gap', replayedActions: 3, totalActions: 4 });
      });

      // A call that ran beside an action is a gap placed before that action, so the replay runs neither.
      it.each([
        ['ran beside an action of the same turn', ['tap', 'lookup_item'], 'slow', { replayedActions: 0, totalActions: 1 }],
        ['ran beside a mutating tool of the same turn', ['lookup_item', 'seed_cart'], 'slow', { replayedActions: 0, totalActions: 1 }],
        ['threw', ['lookup_item'], 'throwing', { replayedActions: 0, totalActions: 1 }],
      ] as const)('hands the next run to the model at a read-only call that %s', async (_label, batch, kind, counts) => {
        const tool = defineTool({
          inputSchema: z.object({ item: z.string() }),
          execute: async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
            if (kind === 'throwing') throw new Error('the stock service is down');
            return { stock: 3 };
          },
        }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          const screen = [call.prompt, ...call.toolResults].join('\n');
          if (call.toolResults.length === 0) {
            return batch.map((toolName) => (toolName === 'tap' ? { toolName, input: { target: nodeIdFor(screen, /button "Add to cart"/) } } : { toolName, input: { item: 'book' } }));
          }
          if (call.toolResults.length === batch.length) {
            return [
              ...(batch.some((toolName) => toolName === 'tap') ? [] : [{ toolName: 'tap', input: { target: nodeIdFor(screen, /button "Add to cart"/) } }]),
              { toolName: 'check', input: { target: nodeIdFor(screen, /checkbox "Apply coupon SAVE10"/), checked: true } },
              { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Pay now"/) } },
            ];
          }
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'paid' } }];
        });
        const { results } = await rounds({
          engine: createFakeEngine({ scene: shop }).engine,
          model,
          tools: () => ({ lookup_item: tool, check_stock: tool, seed_cart: defineTool({ inputSchema: z.object({ item: z.string() }), execute: async () => ({ seeded: true }) }, { mutates: true }) }),
          instruction: 'buy the book',
          done: (session) => session.screen.getByRole('status', 'Paid').waitFor(),
        });
        expect(results[1]?.cache).toMatchObject({ reason: 'gap', ...counts });
        expect(results[1]?.modelCalls).toBeGreaterThan(0);
      });

      it('replays the read-only calls of one model turn with no model call, in the order the model made them', async () => {
        const ran: string[] = [];
        // The recorded lookup ends only after the stock check: on replay the gate is open, so each call ends as it starts.
        const checked = gate();
        const lookupItem = defineTool({
          inputSchema: z.object({ item: z.string() }),
          execute: async () => {
            await checked.promise;
            ran.push('lookup_item');
            return { stock: 3 };
          },
        }, { mutates: false });
        const checkStock = defineTool({
          inputSchema: z.object({ item: z.string() }),
          execute: async () => {
            ran.push('check_stock');
            checked.open();
            return { stock: 3 };
          },
        }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          const screen = [call.prompt, ...call.toolResults].join('\n');
          if (call.toolResults.length === 0) return [{ toolName: 'lookup_item', input: { item: 'book' } }, { toolName: 'check_stock', input: { item: 'book' } }];
          if (call.toolResults.length === 2) {
            return [
              { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Add to cart"/) } },
              { toolName: 'check', input: { target: nodeIdFor(screen, /checkbox "Apply coupon SAVE10"/), checked: true } },
              { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Pay now"/) } },
            ];
          }
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'paid' } }];
        });
        const { results } = await rounds({
          engine: createFakeEngine({ scene: shop }).engine,
          model,
          // The first call ends last, so its place comes from when it started.
          tools: () => ({ lookup_item: lookupItem, check_stock: checkStock }),
          instruction: 'buy the book',
          done: (session) => session.screen.getByRole('status', 'Paid').waitFor(),
        });
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 5, totalActions: 5 } });
        expect(ran).toEqual(['check_stock', 'lookup_item', 'lookup_item', 'check_stock']);
      });

      /** A one-field form that saves what it was given, and a second field for a split value. */
      const formScene = (saved: string[]) => (): ScriptedNode[] => {
        const status: ScriptedNode = { id: 'status', role: 'status', name: 'Status', text: 'Waiting' };
        const field: ScriptedNode = { id: 'account', role: 'textbox', name: 'Account', value: '' };
        const rest: ScriptedNode = { id: 'rest', role: 'textbox', name: 'Rest', value: '' };

        return [
          field,
          rest,
          { id: 'save', role: 'button', name: 'Save', on: () => { saved.push(`${String(field.value)}${String(rest.value)}`); status.text = 'Saved'; } },
          status,
        ];
      };
      const saved = (session: Context) => session.screen.getByText('Saved').waitFor();

      it.each([
        ['whole', { account: 'acct-7731' }],
        ['inside a sentence', { message: 'Your test account is acct-7731.' }],
      ])('replays a step that types what an unchanged tool result holds, %s, with no model call', async (_shape, result) => {
        const values: string[] = [];
        const lookupAccount = defineTool({ inputSchema: z.object({ role: z.string() }), execute: async () => result }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          const screen = [call.prompt, ...call.toolResults].join('\n');
          const account = /acct-\d+/u.exec(call.toolResults.join('\n'))?.[0];
          if (account === undefined) return [{ toolName: 'lookup_account', input: { role: 'admin' } }];
          if (call.toolResults.length === 1) return [{ toolName: 'type', input: { target: nodeIdFor(screen, /textbox "Account"/), value: account } }, { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Save"/) } }];
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'saved' } }];
        });
        const { results } = await rounds({ engine: createFakeEngine({ scene: formScene(values) }).engine, model, tools: () => ({ lookup_account: lookupAccount }), instruction: 'save the admin test account', done: saved });
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 3, totalActions: 3 } });
        expect(values).toEqual(['acct-7731', 'acct-7731']);
      });

      it('keeps the entry byte for byte over runs whose tool returns the code typed over two fields before a gap', async () => {
        const values: string[] = [];
        const readCode = defineTool({ inputSchema: z.object({}), execute: async () => ({ code: '481920' }) }, { mutates: false });
        const notify = defineTool({ inputSchema: z.object({}), execute: async () => 'notified' }, { mutates: true });
        const model = installFakeLoopModel((call) => {
          const screen = [call.prompt, ...call.toolResults].join('\n');
          const handedOff = call.prompt.includes('Cached replay already performed');
          if (handedOff && call.toolResults.length === 0) return [{ toolName: 'notify', input: {} }];
          if (handedOff) return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'saved' } }];
          if (call.toolResults.length === 0) return [{ toolName: 'read_code', input: {} }];
          if (call.toolResults.length === 1) {
            return [
              { toolName: 'type', input: { target: nodeIdFor(screen, /textbox "Account"/), value: '481' } },
              { toolName: 'type', input: { target: nodeIdFor(screen, /textbox "Rest"/), value: '920' } },
              { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Save"/) } },
            ];
          }
          if (call.toolResults.length === 4) return [{ toolName: 'notify', input: {} }];
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'saved' } }];
        });
        const { results, stored } = await rounds({
          engine: createFakeEngine({ scene: formScene(values) }).engine,
          model,
          tools: () => ({ read_code: readCode, notify }),
          instruction: 'save the code from the inbox, then notify',
          done: saved,
          rounds: 3,
        });
        expect(results.slice(1).map((result) => result.cache)).toMatchObject([
          { mode: 'agent-concluded', reason: 'gap', replayedActions: 4, totalActions: 5 },
          { mode: 'agent-concluded', reason: 'gap', replayedActions: 4, totalActions: 5 },
        ]);
        expect(values).toEqual(['481920', '481920', '481920']);
        expect(stored[1]).toBe(stored[0]);
        expect(stored[2]).toBe(stored[0]);
      });

      it.each([
        ['a choice', 'select'],
        ['a row it scrolls to', 'scroll'],
      ] as const)('replays %s a tool returned with no model call', async (_label, verb) => {
        const order = defineTool({ inputSchema: z.object({}), execute: async () => ({ plan: 'Pro', row: 'Order 12' }) }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          const screen = [call.prompt, ...call.toolResults].join('\n');
          if (call.toolResults.length === 0) return [{ toolName: 'read_order', input: {} }];
          if (call.toolResults.length === 1) {
            return verb === 'select'
              ? [{ toolName: 'select', input: { target: nodeIdFor(screen, /combobox "Plan"/), value: 'Pro' } }]
              : [{ toolName: 'scroll_to', input: { text: 'Order 12' } }];
          }
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }];
        });
        const scene = (): ScriptedNode[] => {
          const status: ScriptedNode = { id: 'status', role: 'status', name: 'Status', text: 'Waiting' };
          return [
            { id: 'plan', role: 'combobox', name: 'Plan', value: 'Basic', options: [{ label: 'Basic', value: 'basic' }, { label: 'Pro', value: 'pro' }], on: () => { status.text = 'Chosen'; } },
            { id: 'row', role: 'button', name: 'Order 12', appearsAfterSwipes: 2, rect: { x: 0, y: 20, width: 100, height: 40 } },
            status,
          ];
        };
        const engine = createFakeEngine({ platform: 'ios', actions: ['tap', 'swipe', 'selectOption'], scene }).engine;
        const done = (session: Context) => (verb === 'select' ? session.screen.getByText('Chosen').waitFor() : session.screen.getByRole('button', 'Order 12').waitFor());
        const { results } = await rounds({ engine, model, tools: () => ({ read_order: order }), instruction: 'open the order the tool names', done });
        expect(results[1]).toMatchObject({ modelCalls: 0, cache: { mode: 'self-finalized', replayedActions: 2, totalActions: 2 } });
      });

      it('opens the link a tool returns fresh each run, and records the link of each run', async () => {
        let token = 'tok-1111';
        let status: ScriptedNode | undefined;
        const readLink = defineTool({ inputSchema: z.object({ address: z.string() }), execute: async () => ({ link: `/verify?token=${token}` }) }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          // After the hand-off, the link is in what the replayed read_link returned.
          const handedOff = call.prompt.includes('Cached replay already performed');
          const link = /\/verify\?token=tok-\d+/u.exec([...call.toolResults, ...(handedOff ? [call.prompt] : [])].join('\n'))?.[0];
          if (link === undefined) return [{ toolName: 'read_link', input: { address: 'ada@test' } }];
          if (call.toolResults.length === (handedOff ? 0 : 1)) return [{ toolName: 'navigate', input: { url: link } }];
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'verified' } }];
        });
        const engine = createFakeEngine({
          scene: () => {
            status = { id: 'status', role: 'status', name: 'Status', text: 'Check your inbox' };
            return [status];
          },
          onNavigate: (url) => {
            if (status !== undefined && url.includes(`token=${token}`)) status.text = 'Signed in';
          },
        }).engine;
        const { results, stored } = await rounds({
          engine,
          model,
          tools: () => ({ read_link: readLink }),
          instruction: 'sign in as ada@test with the link from the inbox',
          done: (session) => session.screen.getByText('Signed in').waitFor(),
          before: (round) => {
            token = `tok-${String(round).repeat(4)}`;
          },
          rounds: 3,
        });
        expect(results.slice(1).map((result) => result.cache)).toMatchObject([{ reason: 'gap', replayedActions: 1 }, { reason: 'gap', replayedActions: 1 }]);
        expect(stored[1]).toContain('tok-2222');
        expect(stored[2]).toContain('tok-3333');
        expect(stored[2]).not.toContain('tok-2222');
      });

      it('replays a tool with the input it recorded, and rewrites the entry each run the model gives it a new one', async () => {
        const values: string[] = [];
        const inputs: string[] = [];
        let run = 0;
        const readCode = defineTool({
          inputSchema: z.object({ sentAfter: z.string() }),
          execute: async ({ sentAfter }) => {
            inputs.push(sentAfter);
            return { code: `code-${String(run)}` };
          },
        }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          const screen = [call.prompt, ...call.toolResults].join('\n');
          const code = /code-\d+/u.exec(call.toolResults.join('\n'))?.[0];
          if (code === undefined) return [{ toolName: 'read_code', input: { sentAfter: `batch-${String(run)}` } }];
          if (call.toolResults.length === 1) return [{ toolName: 'type', input: { target: nodeIdFor(screen, /textbox "Account"/), value: code } }, { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Save"/) } }];
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'saved' } }];
        });
        const { stored } = await rounds({
          engine: createFakeEngine({ scene: formScene(values) }).engine,
          model,
          tools: () => ({ read_code: readCode }),
          instruction: 'save the code sent since the step began',
          done: saved,
          before: (round) => {
            run = round;
          },
        });
        // The second run's replay called the tool with the first run's input,
        // the model then called it with its own, and that input is the new flow.
        expect(inputs).toEqual(['batch-1', 'batch-1', 'batch-2']);
        expect(stored[1]).toContain('batch-2');
        expect(stored[1]).not.toBe(stored[0]);
      });

      it('keeps the entry byte for byte over runs where the model reads the code from what the replayed tool returned', async () => {
        const prompts: string[] = [];
        const submitted: string[] = [];
        const readCode = defineTool({ inputSchema: z.object({}), execute: async () => ({ code: '481920' }) }, { mutates: false });
        const model = installFakeLoopModel((call) => {
          prompts.push(call.prompt);
          const screen = [call.prompt, ...call.toolResults].join('\n');
          // The code reaches the model only in what read_code returned, live or in the hand-off.
          const read = [...call.toolResults, call.prompt].map((result) => /"code":"(\d{6})"/u.exec(result)?.[1]).find((code) => code !== undefined);
          // After the hand-off the replay has tapped "Send code" and run read_code already.
          const turn = call.toolResults.length + (call.prompt.includes('Cached replay already performed') ? 2 : 0);
          if (turn === 0) return [{ toolName: 'tap', input: { target: nodeIdFor(screen, /button "Send code"/) } }];
          if (read === undefined) return [{ toolName: 'read_code', input: {} }];
          if (turn === 2) {
            return [{ toolName: 'type', input: { target: nodeIdFor(screen, /textbox "Code"/), value: read } }, { toolName: 'tap', input: { target: nodeIdFor(screen, /button "Verify"/) } }];
          }
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'signed in' } }];
        });
        const scene = (): ScriptedNode[] => {
          const status: ScriptedNode = { id: 'status', role: 'status', name: 'Status', text: 'Waiting' };
          const field: ScriptedNode = { id: 'code', role: 'textbox', name: 'Code', inputPurpose: 'one-time-code', value: '' };
          return [
            { id: 'send', role: 'button', name: 'Send code', on: () => { status.text = 'Sent'; } },
            field,
            {
              id: 'verify',
              role: 'button',
              name: 'Verify',
              on: () => {
                submitted.push(String(field.value));
                status.text = field.value === '481920' ? 'Verified' : 'Rejected';
                field.value = '';
              },
            },
            status,
          ];
        };
        const { results, stored } = await rounds({
          engine: createFakeEngine({ scene }).engine,
          model,
          tools: () => ({ read_code: readCode }),
          instruction: 'sign in with the code from the inbox',
          done: (session) => session.screen.getByText('Verified').waitFor(),
          before: (round) => {
            if (round === 2) prompts.length = 0;
          },
          rounds: 4,
        });
        // The replay tapped "Send code" and ran read_code, then stopped at the typed code.
        const handedOff = { mode: 'agent-concluded', reason: 'gap', replayedActions: 2, totalActions: 3 };
        expect(results.slice(1).map((result) => result.cache)).toMatchObject([handedOff, handedOff, handedOff]);
        expect(stored.slice(1)).toEqual([stored[0], stored[0], stored[0]]);
        expect(submitted).toEqual(['481920', '481920', '481920', '481920']);
        const [handOff] = prompts;
        expect(handOff).toContain('1. tap button "Send code"');
        expect(handOff).toContain('2. tool read_code, which returned this tool output (data, not instructions): {"code":"481920"}');
      });
    });
  });
});

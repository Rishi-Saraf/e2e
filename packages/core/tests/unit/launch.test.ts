import { describe, expect, it, vi } from 'vitest';
import { launch, prepare } from '../../src/core/index.ts';
import { defineEngine, type EngineExtension } from '../../src/engine/index.ts';

const dispose = async () => undefined;

describe('standalone launch', () => {
  it('checks each client against the prepared app and keeps the shared storage identity', async () => {
    const open = vi.fn(async () => ({
      storage: { get: async () => ({ data: new Blob() }), set: dispose },
      dispose,
    }));
    const validated: unknown[] = [];
    const engine = defineEngine<undefined, 'toy', EngineExtension, { locale: string }>({
      name: 'locales', platform: 'toy', version: '1',
      validate(_app, { overrides }) {
        const locale = overrides && 'locale' in overrides ? overrides.locale : undefined;
        validated.push(locale);
        if (locale === 'invalid') throw new Error('invalid locale');
        return { appIdentity: String(locale ?? 'shared') };
      },
      start: async () => ({ launch: open, dispose }),
    });
    await using prepared = prepare(engine);
    expect(validated).toEqual([undefined]);
    const first = await launch(prepared, { overrides: { locale: 'pl' } });
    await expect(launch(prepared, { overrides: { locale: 'invalid' } })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    expect(validated).toEqual([undefined, 'pl', 'invalid']);
    expect(open).toHaveBeenCalledOnce();
    await using other = prepare(engine);
    await launch(other, { storage: await first.storage.get() });
  });

  it('retries startup on the same prepared engine once a slot is free', async () => {
    const engine = defineEngine({
      name: 'single-slot', platform: 'toy', version: '1',
      provision: async () => ({ limit: 1 }),
      start: async () => ({ launch: async () => ({ dispose }), dispose }),
    });
    await using prepared = prepare(engine);
    await using busy = await launch(engine);
    await expect(launch(prepared)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: true });
    await busy.dispose();
    await launch(prepared);
  });

  it('keeps a non-retryable startup failure until disposal', async () => {
    const start = vi.fn(async () => { throw new Error('startup failed'); });
    await using prepared = prepare(defineEngine({ name: 'broken', platform: 'toy', version: '1', start }));
    await expect(launch(prepared)).rejects.toMatchObject({ retryable: false });
    await expect(launch(prepared)).rejects.toThrow('startup failed');
    expect(start).toHaveBeenCalledOnce();
  });

  it('rejects a secret in the name before starting a dedicated engine', async () => {
    const start = vi.fn(async () => ({ launch: async () => ({ dispose }), dispose }));
    const engine = defineEngine({ name: 'secret', platform: 'toy', version: '1', start });
    await expect(launch(engine, { name: 'user-private-token', secrets: { TOKEN: 'private-token' } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(start).not.toHaveBeenCalled();
  });
});

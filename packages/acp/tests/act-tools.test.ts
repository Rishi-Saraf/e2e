import { defineTool } from 'e2e/agent';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { cleanups, context, pass, scripted, withTools } from './scripted.ts';

/** The calls of `name` the scripted agent logged, with what each answered. */
function callsOf(log: () => Record<string, unknown>[], name: string): string[] {
  return log().filter((entry) => entry['call'] === name).map((entry) => JSON.stringify(entry['result']));
}

describe('acp tools', () => {
  it('sends the image of a toModelOutput content result beside its text', async () => {
    const chart = defineTool({
      description: 'Charts',
      inputSchema: z.object({}),
      execute: async () => 'drawn',
      toModelOutput: () => ({ type: 'content', value: [{ type: 'text', text: 'the chart' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: new Uint8Array([137, 80, 78, 71]) } }] }),
    }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'chart', args: {} }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(withTools(step.ctx, { chart }))).resolves.toMatchObject({ status: 'passed' });
    const [result] = callsOf(log, 'chart');
    expect(result).toContain('the chart');
    expect(result).toContain('"mimeType":"image/png"');
  });

  it('lists a callable Standard Schema, with an instance in its JSON Schema sent as its toJSON', async () => {
    class Site {
      toJSON() {
        return { type: 'string', format: 'uri' };
      }
    }
    // ArkType's shape: the schema is a function carrying `~standard`.
    const inputSchema = Object.assign((value: unknown) => value, {
      '~standard': {
        version: 1 as const,
        vendor: 'arktype',
        validate: (value: unknown) => ({ value: value as { site?: string } }),
        jsonSchema: { input: () => ({ type: 'object', properties: { site: new Site() } }), output: () => ({ type: 'object' }) },
      },
    });
    const visit = defineTool({ description: 'Visits', inputSchema: inputSchema as never, execute: async () => 'visited' }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'visit', args: {} }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(withTools(step.ctx, { visit }))).resolves.toMatchObject({ status: 'passed' });
    const session = log().find((entry) => 'session' in entry)?.['session'] as { schemas: Record<string, { properties: Record<string, Record<string, unknown>> }> };
    expect(session.schemas['visit']?.properties['site']).toEqual({ type: 'string', format: 'uri' });
    expect(callsOf(log, 'visit')[0]).toContain('visited');
  });

  it('answers a malformed complete_step with what is wrong with it, and concludes nothing', async () => {
    const { executor, log } = scripted([[{ call: 'complete_step', args: { status: 'maybe', summary: 'unsure' } }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(step.ctx)).resolves.toEqual({ status: 'passed', summary: 'added' });
    const [refused] = callsOf(log, 'complete_step');
    expect(refused).toContain('invalid input: status');
    expect(refused).toContain('"isError":true');
  });
});

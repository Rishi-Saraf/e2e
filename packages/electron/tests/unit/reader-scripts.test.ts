import { describe, expect, it } from 'vitest';
import { READER_INIT_SCRIPTS } from '@e2e-dev/dom';
import { Connection, type Transport } from '../../src/cdp/connection.ts';
import { startWindow } from '../../src/devtools.ts';

interface Sent {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId?: string;
}

function connect(): { readonly connection: Connection; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  const transport: Transport = {
    send: (message) => void sent.push(JSON.parse(message) as Sent),
    onMessage: () => undefined,
    onClose: () => undefined,
    close: () => undefined,
  };
  return { connection: new Connection(transport), sent };
}

describe('the scripts the reader depends on', () => {
  it('are registered before the held window is let go, with no answer waited for in between', () => {
    const { connection, sent } = connect();
    void startWindow(connection.session('S1'));
    // No command was answered, and the release is out already: a held window answers nothing until it runs.
    expect(sent.map(({ method, sessionId }) => [sessionId, method])).toEqual([
      ['S1', 'Page.enable'], ['S1', 'Runtime.enable'],
      ...READER_INIT_SCRIPTS.map(() => ['S1', 'Page.addScriptToEvaluateOnNewDocument']),
      ['S1', 'Runtime.runIfWaitingForDebugger'],
    ]);
    expect(sent.slice(2, -1).map(({ params }) => params)).toEqual(READER_INIT_SCRIPTS.map((source) => ({ source, runImmediately: true })));
  });
});

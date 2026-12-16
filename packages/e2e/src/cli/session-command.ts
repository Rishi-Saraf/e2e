import type { Command } from 'commander';
import { VIEWPORT_LIMITS } from '@e2e-dev/core/lib/internal/geometry';
import { SESSION_BOUNDS } from '../session-tools/bounds.ts';

/** Define the public grammar without loading the host or any engine on other CLI commands. */
export function registerSessionCommand(program: Command, parseBoundedInt: (bounds: { min: number; max: number }) => (value: string) => number): void {
  const group = program.command('session')
    .summary('drive a live app across terminal commands')
    .description('Open a project target, read its screen with snapshot, then act on the node ids. Run lines to see the steps you can reuse in a test. Use tools for the actions the target supports. Close the session when finished.')
    .option('-s, --session <name-or-id>', 'name a new session or choose an open one (optional with one session)')
    .option('--config <path>', 'project config file (default: nearest e2e.config.*)')
    .option('--json', 'print a structured result, including tool errors')
    .addHelpText('after', '\nExamples:\n  e2e session open --target web\n  e2e session snapshot\n  e2e session click n3\n  e2e session lines\n  e2e session close\n\nFor the Playwright CLI commands and flags, use e2e-web session --help.');

  /** Let Commander own positional arguments, option parsing and usage errors. */
  function add(signature: string, summary: string): Command {
    const command = group.command(signature).description(summary);
    return command.action(async () => {
      const { runSession } = await import('./session.ts');
      process.exitCode = await runSession(command.name(), command.processedArgs, command.optsWithGlobals());
    });
  }

  add('open [path]', 'open a target at a path, or an explicit engine at a URL')
    .option('--target <name>', 'target from the config')
    .option('--headed', 'show the app when the engine supports it')
    .option('--path <path>', 'initial path against the target URL or app link base')
    .option('--test <test>', 'run one test before taking control')
    .option('--attach <id>', 'drive a paused test by its pause id')
    .option('--engine <package-or-json>', 'engine package or JSON factory specification when there is no config')
    .option('--url <url>', 'app URL for --engine')
    .option('--bundle-id <id>', 'installed app for --engine')
    .option('--app-path <path>', 'app build for --engine')
    .option('--app <json>', 'app options for --engine')
    .option('--max-sessions <n>', `project limit at first open, ${SESSION_BOUNDS.min} through ${SESSION_BOUNDS.max} (default: ${SESSION_BOUNDS.default}, only 1 on Bun)`, parseBoundedInt(SESSION_BOUNDS));
  add('list', 'list open sessions for this project').option('--all', 'include all projects for this user');
  add('close', 'close one session').option('--all', 'close every session for this project');
  add('close-all', 'close every session for this project');
  add('tools [tool]', 'describe the session tools or the arguments of one tool');
  add('call <tool> [json]', 'run a session tool with a JSON object')
    .option('--file <field=path>', 'read a UTF-8 argument from a file in the calling directory (repeatable)', (value: string, files: string[] = []) => [...files, value])
    .option('--out <path>', 'save a screenshot inside the project');
  add('snapshot', 'show the current screen and its node ids');
  add('click <target> [button]', 'tap a node or right-click it (left or right)');
  add('dblclick <target>', 'double-tap a node');
  add('hover <target>', 'hover over a node');
  add('drag <from> <to>', 'drag one node onto another');
  add('fill <target> <text>', 'replace the value of an input').option('--submit', 'press Enter afterwards');
  add('type <text>', 'type at the caret (requires keyboard input, otherwise use fill)').option('--submit', 'press Enter afterwards');
  add('press <key>', 'press a key (requires keyboard input, otherwise use call press with a target)');
  add('select <target> <value>', 'select an option');
  add('check <target>', 'check a box');
  add('uncheck <target>', 'clear a checkbox');
  add('upload <target> <files...>', 'set files on an input using paths from the project root');
  add('goto <url>', 'navigate to a URL');
  add('go-back', 'go back');
  const side = parseBoundedInt(VIEWPORT_LIMITS);
  const tab = parseBoundedInt({ min: 1, max: Number.MAX_SAFE_INTEGER });
  add('resize', 'set the viewport in pixels').argument('<width>', 'width in pixels', side).argument('<height>', 'height in pixels', side);
  add('tab-select', 'show a tab numbered from 1').argument('<number>', 'tab number', tab);
  add('tab-close', 'close a tab numbered from 1').argument('<number>', 'tab number', tab);
  add('screenshot [path]', 'save a masked screenshot inside the project').option('--filename <path>', 'screenshot path');
  add('video-start [name]', 'start recording the app without masking any content');
  add('video-stop', 'finish recording');
  add('run-code [code]', 'run trusted JavaScript against the test fixtures').option('--filename <file>', 'read the code from a file in the calling directory');
  add('lines', 'print the test lines collected so far');
}

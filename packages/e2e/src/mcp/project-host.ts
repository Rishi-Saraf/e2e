/** Project and engine resolution shared by the stdio and terminal session hosts. */
import { loadEngineConfig, loadProjectConfig, locateProjectConfig } from './config.ts';
import { userEnginesDir } from './default-engine.ts';
import { connectHeldTest } from './step-attachment.ts';
import { SessionHost, type SessionHostOptions } from './session.ts';

interface ProjectHostOptions extends Pick<SessionHostOptions, 'env' | 'headed' | 'log' | 'maxSessions' | 'onSessionEnd' | 'onAutoClose' | 'withholdOutput' | 'terminalOpening'> {
  readonly cwd: string;
  readonly version: string;
  readonly configPath?: string | undefined;
  readonly projectRoot?: string | undefined;
  readonly target?: string | undefined;
}

/** Share one project and one set of app processes across sessions in this host. */
export function projectSessionHost(options: ProjectHostOptions): SessionHost {
  const terminal = options.terminalOpening !== undefined;
  return new SessionHost({
    ...options,
    defaultTarget: options.target,
    connectAttachment: (id, sessionId, signal, cwd = options.cwd) =>
      connectHeldTest(cwd, options.version, id, sessionId, signal, (text) => options.log('info', text), terminal),
    locateConfig: (configPath) => locateProjectConfig({ terminal, cwd: options.cwd, configPath: configPath ?? options.configPath }),
    loadConfig: (configPath, graph) => loadProjectConfig(configPath, options.env, graph, options.projectRoot),
    loadEngineConfig: (session) => loadEngineConfig({ terminal, cwd: options.cwd, configPath: options.configPath, env: options.env, enginesDir: userEnginesDir() }, session),
  });
}

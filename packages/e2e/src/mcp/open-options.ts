import { z } from 'zod';

/** The same closed set of options reaches the host through either transport. */
export const OpenSessionSchema = z.object({
  attach: z.string().min(1).optional().describe('The ID from a pause header; excludes every other argument'),
  target: z.string().min(1).optional().describe('Target name from the config; required when the config declares several'),
  config: z.string().min(1).optional().describe("Path to an e2e config file, absolute or relative to the server's working directory; default: the nearest e2e.config.ts, .mts, .js, or .mjs"),
  headed: z
    .boolean()
    .optional()
    .describe('Show the browser or simulator; pass true when the user wants to watch. Default: headless, unless the server was started with --headed'),
  path: z
    .string()
    .min(1)
    .optional()
    .describe('The page to open instead of the app\'s root: "/settings/members", against the app URL, or on a device against its app.linkBase'),
  test: z
    .string()
    .min(1)
    .optional()
    .describe('One test to run first, named as npx e2e run takes it: tests/checkout.e2e.ts:12 (the line of its test( call, not a failing line inside it), or a file or name that selects one test. afterEach hooks and fixture teardown run at close_session. To rerun an edited test, close_session and open_session with test again'),
  engine: z
    .union([
      z.string().min(1),
      z
        .object({
          package: z.string().min(1).describe('The package, with a subpath when the factory lives on one: @e2e-dev/testmu/web'),
          export: z.string().min(1).optional().describe('The export to call; default: the default export'),
          options: z
            .record(z.string(), z.unknown())
            .optional()
            .describe('What the factory is called with, as in an e2e.config.ts'),
        })
        .strict(),
    ])
    .optional()
    .describe(
      'Only where the project has no config file: the engine to open on. A package name calls its default export with no options: "@e2e-dev/web". An object passes options, and an option of this same shape is called first and replaced by its result, which is how an engine gets a device or browser provider: {package: "@e2e-dev/mobile", options: {platform: "ios", device: {package: "@e2e-dev/limrun", export: "limrun", options: {region: "eu"}}}}. Excludes target, config, and test',
    ),
  app: z
    .looseObject({
      url: z.string().min(1).optional().describe('The URL the session opens, and the base of relative navigation'),
      bundleId: z.string().min(1).optional().describe("An installed app to launch, as the engine names one: a bundle id, a package, an app's name, or an executable's name"),
      appPath: z.string().min(1).optional().describe("A build, relative to the server's working directory: a desktop .app or .exe the engine launches, or a mobile .app, .ipa, or .apk it installs and launches"),
    })
    .optional()
    .describe(
      "With engine: the app under test, with any key of a config target's app, such as launchArguments, permissions, or command. @e2e-dev/web needs url; @e2e-dev/mobile and @e2e-dev/desktop need bundleId or appPath",
    ),
}).strict();

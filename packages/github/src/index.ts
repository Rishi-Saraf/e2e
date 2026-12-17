/**
 * `@e2e-dev/github` public surface: the `github()` reporter factory. The
 * reporter posts one pull request comment per run from GitHub Actions,
 * through the `reporters` seam of `e2e`, writes the same text to the job
 * summary, and can publish an HTML or Markdown report to the pull request's
 * Artifacts tab. The Markdown page itself is `renderMarkdownReport` from `e2e`.
 */

export { github } from './reporter.ts';
export type { GitHubArtifact, GitHubArtifactOptions, GitHubArtifactRenderer, GitHubOptions } from './reporter.ts';

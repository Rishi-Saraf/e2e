/**
 * `@e2e-dev/html-reporter` public surface: `htmlReporter()` writes one
 * self-contained HTML page per run through the `reporters` seam of `e2e`, and
 * `htmlReport()` renders the same page in memory (for example to pass to
 * `github({ artifact: htmlReport() })`). The page itself is the app under
 * `app/`, built into a single file at package build time.
 */

export { htmlReport, htmlReporter } from './reporter.ts';
export type { HtmlReportDocument, HtmlReportOptions, HtmlReportRenderer, HtmlReporterOptions } from './reporter.ts';

---
'e2e': minor
---

**Breaking:** Rename `run.vcs` to `run.git` and replace `run.environment.ci` with a structured `run.ci` object in reports and `run-started` events.

#### Migration

```diff
- const branch = report.run.vcs?.branch;
- const isCi = report.run.environment.ci;
+ const branch = report.run.git?.branch;
+ const isCi = Boolean(report.run.ci);
```

`run.ci` exposes `provider`, `runId`, attempt, job, run URL, and pull request metadata on GitHub Actions, GitLab CI, CircleCI, and Buildkite (and `{}` on other CIs).

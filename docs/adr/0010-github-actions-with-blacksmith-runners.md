# GitHub Actions with standard GitHub-hosted runners

GitHub Actions orchestrates CI, security scans, previews, cleanup, releases, and production deployments. We originally chose Blacksmith for runner performance and caching. Now that the repository is public, [standard GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#standard-github-hosted-runners-for-public-repositories) provide every native target we need with free compute minutes. Workflows should be split by purpose so validation, preview deployment, preview cleanup, and production promotion can evolve independently.

## Consequences

- `ci` should install with the pnpm lockfile, enforce dependency guardrails, lint, typecheck, and test.
- `preview` should create or update PR-scoped infrastructure, run migrations for the preview schema, deploy preview apps, and report preview URLs.
- `cleanup-preview` should destroy PR-scoped resources on close and run a scheduled janitor for stale resources.
- `deploy-production` should run only from `main` after CI passes, require GitHub Environment approval, run migrations for production, and deploy apps through GitHub Environment protections.
- Cloudflare credentials should be environment-scoped and least-privileged where practical.
- Build and smoke-test each CLI binary on its native OS and architecture. Revisit compute costs if the repository becomes private or a job needs a larger runner.

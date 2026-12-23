# GitHub Actions with standard GitHub-hosted runners

GitHub Actions orchestrates CI, security scans, previews, cleanup, releases, and production deployments. We originally chose Blacksmith for runner performance and caching. Now that the repository is public, [standard GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#standard-github-hosted-runners-for-public-repositories) provide every native target we need with free compute minutes, with one exception: `Deploy Production` runs on `blacksmith-2vcpu-ubuntu-2404` because Cloudflare's edge returns HTTP 403 to the post-deploy content routing readiness probe from GitHub-hosted `ubuntu-24.04` runners ([AP-508](https://linear.app/zaks-io/issue/AP-508)). Workflows should be split by purpose so validation, preview deployment, preview cleanup, and production promotion can evolve independently.

## Consequences

- `ci` should install with the pnpm lockfile, enforce dependency guardrails, lint, typecheck, and test.
- `preview` should create or update PR-scoped infrastructure, run migrations for the preview schema, deploy preview apps, and report preview URLs.
- `cleanup-preview` should destroy PR-scoped resources on close and run a scheduled janitor for stale resources.
- `deploy-production` should run only from `main` after CI passes, require GitHub Environment approval, run migrations for production, and deploy apps through GitHub Environment protections. It remains on `blacksmith-2vcpu-ubuntu-2404` until GitHub-hosted runner egress passes the production content readiness probe cleanly, while every other workflow stays on free GitHub-hosted runners.
- Cloudflare credentials should be environment-scoped and least-privileged where practical.
- Build and smoke-test each CLI binary on its native OS and architecture. Revisit compute costs if the repository becomes private or a job needs a larger runner.

# Skill Usage

Use the smallest skill that matches the job. Shared `ziw-*` workflows are installed
globally. See [workflow config](workflow/config.md) for setup and refresh.

| Task                                                           | Skill                           |
| -------------------------------------------------------------- | ------------------------------- |
| Orchestrate a ticket set, filter, or backlog-until-clear run   | `ziw-orchestrate`               |
| Review new `main` commits and queue actionable fixes in Linear | `ziw-code-review` (independent) |
| Implement one ready Linear issue                               | `ziw-implement`                 |
| Review local changes before PR                                 | `ziw-code-review`               |
| Review one PR against its issue and repo invariants            | `ziw-code-review` (independent) |
| Generic local diff or PR bug review                            | `ziw-code-review`               |
| Create a PR from an existing branch                            | `ziw-pr`                        |
| Turn a spec, PRD, or epic into dependency-ordered tickets      | `ziw-to-issues`                 |
| Triage and reconcile tracker issues, make tickets agent-ready  | `ziw-triage`                    |
| Set up or refresh a repo for agent workflows                   | `ziw-setup`                     |
| Work on Neon setup or Postgres platform tasks                  | `agent-paste-neon-postgres`     |

## Recurring Loops To Run

Run these side by side:

- `ziw-orchestrate` keeps Linear, delegated agents,
  PR checks, and review feedback moving.
- `ziw-code-review` independent mode reviews newly landed `main`
  commits and queues actionable fixes in Linear.

## Runtime Locations

Codex reads `~/.agents/skills` and Claude reads `~/.claude/skills`. Cursor workers
should also read `.cursor/rules/agent-paste.mdc` and [the remote guide](remote-cursor-agent.md).
Keep `agent-paste-neon-postgres` in the repo. Log upstream workflow requests in
AP-98 with category `config-gap`.

## Status Vocabulary

Use the status meanings from `docs/agents/workflow.md`:

- `Todo`
- `Triage`
- `Backlog`
- `In Progress`
- `Blocked`
- `In Review`
- `Changes Requested`
- `Ready to Merge`
- `Done`
- `Canceled`
- `Duplicate`

When a runtime or Linear workspace lacks one of these states, use the closest
configured state only after saying which mapping is being used.

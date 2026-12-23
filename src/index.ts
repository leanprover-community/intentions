import * as core from '@actions/core'
import { context, getOctokit } from '@actions/github'
import { readConfig, expiryEnabled } from './config.js'
import { parseCommand, type Command } from './command.js'
import { resolveProjectId, loadFields, type ProjectContext } from './github/projects.js'
import { type Deps } from './commands/deps.js'
import { handleClaim } from './commands/claim.js'
import { handleAssign } from './commands/assign.js'
import { handleDisclaim } from './commands/disclaim.js'
import { handlePropose } from './commands/propose.js'
import { handleWithdraw } from './commands/withdraw.js'
import { handleStatus } from './commands/status.js'
import { runSweep } from './sweep.js'
import { runLifecycle } from './lifecycle.js'
import { retryTransient } from './github/retry.js'
import { withFailureReply } from './commands/failure.js'

async function main(): Promise<void> {
  const cfg = readConfig()
  const octokit = retryTransient(getOctokit(cfg.token))
  // Separate client for Issue/PR REST + repo-level GraphQL reads, so those run on repo-token
  // (the workflow GITHUB_TOKEN) rather than the Projects PAT. Same client when repo-token is unset.
  const repoOctokit = retryTransient(getOctokit(cfg.repoToken))
  const { owner, repo } = context.repo

  // Resolve the board + fields. This is also our read-side permission probe: if the token
  // cannot see the project, we fail here with a clear message rather than deep in a mutation.
  let ctx: ProjectContext
  try {
    const projectId = await resolveProjectId(octokit, owner, repo, cfg.projectTitle)
    const fields = await loadFields(octokit, projectId, cfg.statusField, cfg.expiryField, cfg.noteField)
    ctx = { projectId, ...fields }
  } catch (err) {
    core.setFailed(
      `Could not read the project board. This is usually a token problem — the default GITHUB_TOKEN cannot access org Projects v2; use a GitHub App installation token or a fine-grained PAT with Projects/Issues/Pull-requests write (and SAML-authorized for the org). Underlying error: ${(err as Error).message}`,
    )
    return
  }

  // Config guard: expiry on but no field to store it in.
  if (expiryEnabled(cfg) && !ctx.expiryFieldId) {
    core.setFailed(
      `default-ttl is set but the board has no Text field named "${cfg.expiryField}". Add that field (see examples/board-setup.md) or set default-ttl: none to disable expiry.`,
    )
    return
  }

  if (cfg.mode === 'sweep') {
    await runSweep(octokit, repoOctokit, cfg, ctx)
    return
  }

  if (cfg.mode === 'lifecycle') {
    await runLifecycle(octokit, repoOctokit, cfg, ctx)
    return
  }

  // mode === 'command'
  const comment = context.payload.comment as { body?: string; user?: { login?: string } } | undefined
  const issue = context.payload.issue as { number?: number; pull_request?: unknown } | undefined
  if (!comment?.body || !issue?.number || !comment.user?.login) {
    core.info('Not an issue_comment event with the expected payload; nothing to do.')
    return
  }
  if (issue.pull_request) {
    core.info('Comment is on a pull request, not an issue; ignoring.')
    return
  }

  const command = parseCommand(comment.body)
  if (!command) {
    core.info('Comment is not an intentions command; ignoring.')
    return
  }

  const deps: Deps = {
    octokit,
    repoOctokit,
    cfg,
    ctx,
    owner,
    repo,
    issueNumber: issue.number,
    actor: comment.user.login,
  }

  await withFailureReply(deps, () => runCommand(deps, command))
}

async function runCommand(deps: Deps, command: Command): Promise<void> {
  const { cfg } = deps
  switch (command.kind) {
    case 'claim':
      await handleClaim(deps, command.expiryArg, command.note)
      break
    case 'assign':
      await handleAssign(deps, command.target, command.expiryArg, command.note)
      break
    case 'disclaim':
      await handleDisclaim(deps)
      break
    case 'propose':
      await handlePropose(deps, command.pr)
      break
    case 'withdraw':
      await handleWithdraw(deps, command.pr)
      break
    case 'status':
      // Off by default: a project that has not enabled them should not have ordinary words like
      // "done" quietly moving its board.
      if (!cfg.statusCommands) {
        core.info(`Status commands are disabled (status-commands: false); ignoring "${command.target}".`)
        break
      }
      await handleStatus(deps, command.target)
      break
  }
}

main().catch((err) => {
  core.setFailed((err as Error).message)
})

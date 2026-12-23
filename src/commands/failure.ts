import { comment } from '../github/issues.js'
import { type Deps, maintainerCc } from './deps.js'

/** The reply posted when a command fails part-way, so the commenter knows to try again. */
export function failureReply(deps: Pick<Deps, 'cfg' | 'actor'>): string {
  return `@${deps.actor} I ran into an error while handling this command, so it may not have taken effect. Please post the same comment again.${maintainerCc(deps.cfg)}`
}

/**
 * Run a command, and if it throws, reply on the issue before rethrowing. A command that fails
 * after its retries would otherwise end in a red run that nobody watches, while the commenter
 * waits for a reply that never comes. The reply is best effort: if it cannot be posted either,
 * the original error is still the one reported.
 */
export async function withFailureReply(deps: Deps, run: () => Promise<void>): Promise<void> {
  try {
    await run()
  } catch (err) {
    try {
      await comment(deps.repoOctokit, deps.owner, deps.repo, deps.issueNumber, failureReply(deps))
    } catch {
      // The reply is a courtesy; the run still fails with the original error below.
    }
    throw err
  }
}

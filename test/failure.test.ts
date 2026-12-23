import { test } from 'node:test'
import assert from 'node:assert/strict'
import { failureReply, withFailureReply } from '../src/commands/failure.js'
import type { Deps } from '../src/commands/deps.js'
import type { Config } from '../src/config.js'

/** Deps whose only live part is `repoOctokit.rest.issues.createComment`, which records its calls. */
function fakeDeps(notifyMaintainers: string[] = [], commentFails = false) {
  const posted: { issue_number: number; body: string }[] = []
  const repoOctokit = {
    rest: {
      issues: {
        createComment: async (p: { issue_number: number; body: string }) => {
          if (commentFails) throw new Error('comment failed too')
          posted.push({ issue_number: p.issue_number, body: p.body })
        },
      },
    },
  }
  const deps = {
    repoOctokit,
    cfg: { notifyMaintainers } as unknown as Config,
    owner: 'o',
    repo: 'r',
    issueNumber: 7,
    actor: 'alice',
  } as unknown as Deps
  return { deps, posted }
}

test('a command that succeeds gets no failure reply', async () => {
  const { deps, posted } = fakeDeps()
  await withFailureReply(deps, async () => {})
  assert.deepEqual(posted, [])
})

test('a command that throws gets a reply asking to post again, and the error is rethrown', async () => {
  const { deps, posted } = fakeDeps()
  await assert.rejects(withFailureReply(deps, async () => { throw new Error('boom') }), /boom/)
  assert.equal(posted.length, 1)
  assert.equal(posted[0]?.issue_number, 7)
  assert.match(posted[0]?.body ?? '', /^@alice .*Please post the same comment again\.$/)
})

test('the failure reply cc-s the configured maintainers', () => {
  const { deps } = fakeDeps(['bob'])
  assert.match(failureReply(deps), /\n\ncc @bob$/)
})

test('if the reply cannot be posted, the original error is still the one raised', async () => {
  const { deps } = fakeDeps([], true)
  await assert.rejects(withFailureReply(deps, async () => { throw new Error('boom') }), /boom/)
})

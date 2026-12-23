import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getOctokit } from '@actions/github'
import { retryTransient } from '../src/github/retry.js'

type Reply = { status: number; body: unknown }

/**
 * A client whose HTTP layer answers from `replies`, one per request, and records each request's
 * method and path. Retries are immediate.
 */
function fakeClient(replies: Reply[]) {
  const calls: string[] = []
  const fetch = async (url: string, init: { method: string }) => {
    calls.push(`${init.method} ${new URL(url).pathname}`)
    const reply = replies.shift()
    if (!reply) throw new Error('unexpected extra request')
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    })
  }
  const octokit = retryTransient(getOctokit('token', { request: { fetch } }), [0, 0, 0])
  return { octokit, calls, remaining: replies }
}

const ok = (body: unknown): Reply => ({ status: 200, body })
const serverError: Reply = { status: 500, body: { message: 'Server Error' } }
const graphqlInternal: Reply = ok({
  data: null,
  errors: [{ message: 'Something went wrong while executing your query on 2026-11-25T15:57:03Z. Please include `0000` when reporting this issue.' }],
})

test('a REST request is retried after a 5xx and returns the eventual success', async () => {
  const { octokit, calls } = fakeClient([serverError, { status: 502, body: {} }, ok({ assignees: [] })])
  const res = await octokit.rest.issues.get({ owner: 'o', repo: 'r', issue_number: 1 })
  assert.deepEqual(res.data, { assignees: [] })
  assert.equal(calls.length, 3)
})

test('a REST request gives up after three retries and throws the last error', async () => {
  const { octokit, calls } = fakeClient([serverError, serverError, serverError, serverError])
  await assert.rejects(octokit.rest.issues.get({ owner: 'o', repo: 'r', issue_number: 1 }), { status: 500 })
  assert.equal(calls.length, 4)
})

test('a 4xx is not retried', async () => {
  const { octokit, calls } = fakeClient([{ status: 404, body: { message: 'Not Found' } }])
  await assert.rejects(octokit.rest.issues.get({ owner: 'o', repo: 'r', issue_number: 1 }), { status: 404 })
  assert.equal(calls.length, 1)
})

test('a GraphQL "Something went wrong" error is retried', async () => {
  const { octokit, calls } = fakeClient([graphqlInternal, ok({ data: { viewer: { login: 'bot' } } })])
  const res = await octokit.graphql<{ viewer: { login: string } }>('query { viewer { login } }')
  assert.equal(res.viewer.login, 'bot')
  assert.deepEqual(calls, ['POST /graphql', 'POST /graphql'])
})

test('a GraphQL internal error that persists is raised after three retries', async () => {
  const { octokit, calls } = fakeClient([graphqlInternal, graphqlInternal, graphqlInternal, graphqlInternal])
  await assert.rejects(octokit.graphql('query { viewer { login } }'), /Something went wrong/)
  assert.equal(calls.length, 4)
})

test('other GraphQL errors are not retried', async () => {
  const { octokit, calls } = fakeClient([ok({ data: null, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a node' }] })])
  await assert.rejects(octokit.graphql('query { node(id: "x") { id } }'), /Could not resolve/)
  assert.equal(calls.length, 1)
})

test('creating a comment is never retried, so it cannot be posted twice', async () => {
  const { octokit, calls, remaining } = fakeClient([serverError, ok({ id: 1 })])
  await assert.rejects(octokit.rest.issues.createComment({ owner: 'o', repo: 'r', issue_number: 1, body: 'hi' }), { status: 500 })
  assert.deepEqual(calls, ['POST /repos/o/r/issues/1/comments'])
  assert.equal(remaining.length, 1)
})

test('other writes are retried', async () => {
  const { octokit, calls } = fakeClient([serverError, { status: 201, body: { assignees: [] } }])
  await octokit.rest.issues.addAssignees({ owner: 'o', repo: 'r', issue_number: 1, assignees: ['a'] })
  assert.deepEqual(calls, ['POST /repos/o/r/issues/1/assignees', 'POST /repos/o/r/issues/1/assignees'])
})

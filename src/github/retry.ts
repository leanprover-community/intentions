import * as core from '@actions/core'
import type { getOctokit } from '@actions/github'

type Octokit = ReturnType<typeof getOctokit>

/** GitHub's wording for an internal GraphQL failure, returned with HTTP 200 and an `errors` array. */
const GRAPHQL_INTERNAL = /something went wrong while executing your query/i

/** Delays before each retry, in milliseconds. Three retries span about 14 seconds. */
export const DELAYS_MS = [2000, 4000, 8000]

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type GraphqlErrors = { message?: string }[] | undefined

/** True for a GitHub-side failure that says nothing about the request itself. */
function isTransient(status: number | undefined, errors: GraphqlErrors): boolean {
  if (status !== undefined && status >= 500) return true
  return (errors ?? []).some((e) => GRAPHQL_INTERNAL.test(e.message ?? ''))
}

/**
 * Retry requests that fail on GitHub's side: HTTP 5xx, and GraphQL responses carrying GitHub's
 * "Something went wrong while executing your query". Everything else (4xx, validation errors,
 * permission errors) is passed through at once.
 *
 * Every write the bot makes is idempotent (set a field, add an item or an assignee, rewrite a PR
 * body) except creating a comment, which a retry after a lost response could post twice; comments
 * are therefore not retried.
 */
export function retryTransient(octokit: Octokit, delaysMs: readonly number[] = DELAYS_MS): Octokit {
  octokit.hook.wrap('request', async (request, options) => {
    const isComment = options.method === 'POST' && /\/issues\/\{?[^/]+\}?\/comments$/.test(options.url)
    for (let attempt = 0; ; attempt++) {
      const lastAttempt = isComment || attempt >= delaysMs.length
      let status: number | undefined
      try {
        const res = await request(options)
        const errors = (res.data as { errors?: GraphqlErrors } | undefined)?.errors
        if (lastAttempt || !isTransient(undefined, errors)) return res
      } catch (err) {
        status = (err as { status?: number }).status
        if (lastAttempt || !isTransient(status, undefined)) throw err
      }
      const delay = delaysMs[attempt] ?? 0
      core.warning(
        `GitHub returned a transient error (${status ?? 'GraphQL internal error'}) for ${options.method} ${options.url}; retrying in ${delay / 1000}s (retry ${attempt + 1} of ${delaysMs.length}).`,
      )
      await sleep(delay)
    }
  })
  return octokit
}

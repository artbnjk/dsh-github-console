/**
 * The four search scopes the panel palette offers (F-01): issues, repositories,
 * commits and users.
 *
 * Why this is not in `lib/gh.mjs`: `gh` is already at 1,580 of its 1,680-line
 * ceiling, and this is four thin wrappers over `gh.call()` — the one exit every
 * GitHub request must take. The gate, the capability matrix and the audit row all
 * live behind `call()`, so a module that only *builds paths* cannot bypass any of
 * them. Reads add no audit row, which is why none of these needs `requireWrite`.
 *
 * Scope names are a closed set on purpose. `POST /search/code` is a fifth
 * GitHub search endpoint and is deliberately absent: `gh_code_search` owns it and
 * forces `repo=owner/name`, because a code search that silently widened to all of
 * GitHub would answer a different question than the one asked (0002 §3.6). The
 * palette therefore cannot reach it through this module.
 */

/** The scopes this module answers for, in the order the palette shows them. */
export const SEARCH_SCOPES = Object.freeze(['issues', 'repositories', 'commits', 'users'])

const ENDPOINT = Object.freeze({
  issues: '/search/issues',
  repositories: '/search/repositories',
  commits: '/search/commits',
  users: '/search/users',
})

/** The first line of a commit message: a subject, not the whole body. */
const subject = (message) => String(message || '').split('\n')[0].trim()

function normalize(scope, item) {
  if (scope === 'issues') {
    return {
      number: item.number,
      title: item.title || '',
      state: item.state || '',
      // A pull request also answers under /search/issues; saying so keeps the
      // result from looking like an issue that cannot be opened as one.
      pull: Boolean(item.pull_request),
      repo: item.repository_url ? String(item.repository_url).split('/repos/')[1] || '' : '',
      user: item.user ? item.user.login : '',
      updatedAt: item.updated_at || '',
      htmlUrl: item.html_url || '',
    }
  }
  if (scope === 'repositories') {
    return {
      fullName: item.full_name || '',
      description: item.description || '',
      private: Boolean(item.private),
      stars: item.stargazers_count || 0,
      language: item.language || '',
      updatedAt: item.updated_at || '',
      htmlUrl: item.html_url || '',
    }
  }
  if (scope === 'commits') {
    return {
      sha: item.sha || '',
      subject: subject(item.commit && item.commit.message),
      repo: item.repository ? item.repository.full_name || '' : '',
      author: item.commit && item.commit.author ? item.commit.author.name || '' : '',
      date: item.commit && item.commit.author ? item.commit.author.date || '' : '',
      htmlUrl: item.html_url || '',
    }
  }
  return {
    login: item.login || '',
    type: item.type || '',
    score: typeof item.score === 'number' ? item.score : null,
    htmlUrl: item.html_url || '',
  }
}

/**
 * One search request through `gh.call()`.
 *
 * `limit` is the `per_page` the API honours (GitHub caps search at 100, and the
 * search rate limit is 30 requests a minute for an authenticated account); the
 * answer reports what it actually got, so a caller cannot mistake a cut list for
 * a complete one.
 *
 * @param {{call: Function}} gh the call() gate
 * @param {string} scope one of SEARCH_SCOPES
 * @param {string} query the text the user typed
 * @param {{limit?: number}} [options]
 */
export async function search(gh, scope, query, options = {}) {
  const key = String(scope || '').trim()
  if (!SEARCH_SCOPES.includes(key)) {
    throw new Error(`未知搜索范围：${key || '(空)'}（可选 ${SEARCH_SCOPES.join(' / ')}）`)
  }
  const text = String(query || '').trim()
  if (!text) throw new Error('搜索词不能为空')
  const limit = Math.min(100, Math.max(1, Number(options.limit) || 20))
  const response = await gh.call(`${ENDPOINT[key]}?q=${encodeURIComponent(text)}&per_page=${limit}`)
  const raw = Array.isArray(response && response.items) ? response.items : []
  const items = raw.slice(0, limit).map((item) => normalize(key, item))
  const total = Number(response && response.total_count)
  return {
    scope: key,
    query: text,
    total: Number.isFinite(total) ? total : items.length,
    returned: items.length,
    // GitHub reports an incomplete count above 1,000; say so instead of letting
    // the number read as the real size of the result set.
    capped: Boolean(response && response.incomplete_results),
    items,
  }
}

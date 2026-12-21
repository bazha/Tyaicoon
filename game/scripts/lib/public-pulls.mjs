// Read public merged pull requests through an injected GitHub JSON GET.
const loginPattern = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
const shaPattern = /^[a-f\d]{40}$/i;

function creditText(value, max) {
  const s = value?.trim();
  return s && s.length <= max && /^[\p{L}\p{M}\p{N} .,'’&+()/-]+$/u.test(s) ? s : undefined;
}

function creditLink(value) {
  try {
    if (typeof value !== 'string' || /[\s\\@%]/u.test(value)) return undefined;
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        !/^[a-z\d.-]+\.[a-z]{2,}$/i.test(url.hostname) ||
        /(?:^|\.)(?:localhost|local|internal|lan|home|corp|test|invalid)$/i.test(url.hostname) ||
        /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(url.hostname) ||
        value.length > 200) return undefined;
    return url.href;
  } catch { return undefined; }
}

function directives(body) {
  const result = {};
  if (typeof body !== 'string') return result;
  if (/^\s*Credit: (?:hide|tool)[^\S\r\n]*\r?$/im.test(body)) return {hidden:true};
  if (body.length > 100000) return result;
  const lines = body.split(/\r?\n/);
  for (const [prefix, key, parse] of [
    ['Credit name: ', 'name', s => creditText(s, 80)],
    ['Credit link: ', 'url', creditLink],
    ['Credit role: ', 'role', s => creditText(s, 140)],
  ]) {
    const matches = lines.filter(line => line.startsWith(prefix));
    if (matches.length === 1) {
      const value = parse(matches[0].slice(prefix.length));
      if (value) result[key] = value;
    }
  }
  return result;
}

export async function publicPulls(repo, scope, request) {
  if (typeof repo !== 'string' || !/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo) ||
      repo.split('/')[1] === '..' || repo.split('/')[1] === '.') throw Error('Invalid repository');
  const root = '/repos/' + repo;
  const meta = await request(root);
  if (meta?.private !== false || meta?.visibility !== 'public' ||
      meta?.full_name?.toLowerCase() !== repo.toLowerCase() || meta?.default_branch !== 'main')
    throw Error('Expected the specified public repository with default branch main');
  const rows = [], seen = new Set();
  for (let page = 1; ; page++) {
    const pulls = await request(root + '/pulls?state=closed&base=main&per_page=100&page=' + page);
    if (!Array.isArray(pulls)) throw Error('Invalid pull request page');
    for (const pr of pulls) {
      if (!Number.isSafeInteger(pr?.number) || pr.number < 1 || seen.has(pr.number)) continue;
      seen.add(pr.number);
      if (!pr.merged_at || !shaPattern.test(pr.merge_commit_sha ?? '') ||
          pr.base?.ref !== 'main' || pr.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() ||
          pr.user?.type !== 'User' || !loginPattern.test(pr.user?.login ?? '') || /(?:-bot$|^(?:github-actions|dependabot|renovate|copilot)$)/i.test(pr.user.login)) continue;
      rows.push({scope, number:pr.number, sha:pr.merge_commit_sha, login:pr.user.login, ...directives(pr.body)});
    }
    if (pulls.length < 100) break;
  }
  return rows;
}

#!/usr/bin/env node
// Attach upstream release notes to a perpetual fork's Gitea releases.
//
// Canonical copy: ~/.claude/commands/perpetual-fork/release-notes.mjs. Vendored
// verbatim into each fork; per-fork settings come from the environment, so
// re-vendor rather than hand-edit.
//
// This reconciles instead of copying notes when a tag is pushed. Upstream often
// publishes its GitHub release hours after the tag, so every run looks for fork
// tags that still lack notes. A tag is the fork's own when its SHA differs from
// upstream's tag of the same name; mirrored upstream tags are left alone.
//
// A hidden marker in the release body records that the notes are attached. An
// existing release without the marker keeps its body, and the notes go below it.
//
// Environment:
//   UPSTREAM_REPO          owner/name on GitHub (required)
//   GITHUB_SERVER_URL, GITHUB_REPOSITORY   ambient in Actions
//   GITEA_TOKEN            needs write:repository
//   NOTES_SOURCE           releases (default): copy the upstream GitHub release.
//                          commits: list upstream commits between consecutive fork
//                          tags, read from their "Upstream: <sha>" trailers. Needs
//                          those commits in the local clone.
//   NOTES_UPDATE_ONLY=1    never create a release. For forks whose build creates it.
//   NOTES_MAX_PAGES        pages of 100 upstream releases to search (default 2)
//   NOTES_DRY_RUN=1        print the planned writes and change nothing
//   NOTES_VIA_TEA=1        call Gitea through `tea api`, for a manual run. Gitea does
//                          not email the publisher, so a backfill run as the
//                          maintainer sends that maintainer no mail.
import { execFileSync, spawnSync } from 'node:child_process';

const env = process.env;
const need = (k) => env[k] || fail(`${k} is not set`);
function fail(msg) { console.error(`::error::${msg}`); process.exit(1); }

const upstream = need('UPSTREAM_REPO');
const repo = need('GITHUB_REPOSITORY');
const gh = `https://github.com/${upstream}`;
const source = env.NOTES_SOURCE || 'releases';
const dryRun = env.NOTES_DRY_RUN === '1';
const viaTea = env.NOTES_VIA_TEA === '1';
const updateOnly = env.NOTES_UPDATE_ONLY === '1';
const maxPages = Number(env.NOTES_MAX_PAGES || 2);
if (!['releases', 'commits'].includes(source)) fail(`unknown NOTES_SOURCE ${source}`);

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });

// tag -> SHA of the ref itself (the tag object for annotated tags).
function remoteTags(remote) {
  const tags = new Map();
  for (const line of git('ls-remote', '--tags', remote).split('\n')) {
    const [sha, ref] = line.split('\t');
    if (ref && !ref.endsWith('^{}')) tags.set(ref.slice('refs/tags/'.length), sha);
  }
  return tags;
}

// Tags that are annotated: ls-remote lists a peeled `<tag>^{}` line for each.
function annotatedTags(remote) {
  return new Set(git('ls-remote', '--tags', remote).split('\n')
    .map((line) => line.split('\t')[1])
    .filter((ref) => ref?.endsWith('^{}'))
    .map((ref) => ref.slice('refs/tags/'.length, -'^{}'.length)));
}

async function gitea(method, path, body) {
  const url = `/repos/${repo}${path}`;
  let status, text;
  if (viaTea) {
    const args = ['api', '-i', '-X', method, ...(body ? ['-d', '@-'] : []), url];
    const r = spawnSync('tea', args, { encoding: 'utf8', input: body && JSON.stringify(body), maxBuffer: 1 << 28 });
    if (r.error) fail(`tea: ${r.error.message}`);
    status = Number(/^(?:HTTP\/\S+ )?(\d{3})\b/m.exec(r.stderr)?.[1]);
    text = r.stdout;
    if (!status) fail(`tea api ${method} ${url}: ${r.stderr}`);
  } else {
    const res = await fetch(`${need('GITHUB_SERVER_URL')}/api/v1${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `token ${need('GITEA_TOKEN')}` },
      body: body && JSON.stringify(body),
    });
    status = res.status;
    text = await res.text();
  }
  if (status < 200 || status > 299) fail(`Gitea ${method} ${url}: ${status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function giteaReleases() {
  const byTag = new Map();
  for (let page = 1; ; page++) {
    const batch = await gitea('GET', `/releases?limit=50&page=${page}`);
    for (const r of batch) byTag.set(r.tag_name, r);
    if (!batch.length) return byTag;
  }
}

// Anonymous calls are limited to 60 an hour per IP, so this lists releases
// instead of asking for each tag. A GitHub outage or rate limit is a warning:
// the next scheduled run retries.
async function upstreamReleases() {
  const byTag = new Map();
  for (let page = 1; page <= maxPages; page++) {
    let batch;
    try {
      const res = await fetch(`https://api.github.com/repos/${upstream}/releases?per_page=100&page=${page}`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'perpetual-fork' },
      });
      if (!res.ok) {
        if (res.status === 404) fail(`GitHub has no repository ${upstream}`);
        throw new Error(`HTTP ${res.status}`);
      }
      batch = await res.json();
    } catch (e) {
      console.log(`::warning::GitHub releases for ${upstream} unavailable (${e.message}); retrying next run`);
      break;
    }
    for (const r of batch) if (!r.draft) byTag.set(r.tag_name, r);
    if (batch.length < 100) break;
  }
  return byTag;
}

// Gitea would link a bare #123 to the fork's own issue 123. Point it upstream.
// The first alternatives match code, links, HTML tags and URLs, and keep them.
function linkRefs(md) {
  const re = /(^(`{3,}|~{3,})[\s\S]*?^\2|`[^`\n]+`|!?\[[^\]\n]*\](?:\([^)\n]*\)|\[[^\]\n]*\])|<[^>\n]+>|https?:\/\/[^\s)>\]]+)|(?<![\w&/#-])#(\d+)\b/gm;
  return md.replace(re, (m, keep, _fence, n) => (keep ? m : `[#${n}](${gh}/issues/${n})`));
}

// Some upstreams title a release without its version, so make sure the tag shows.
function titleFor(tag, r) {
  if (!r.name || r.name === r.tag_name) return tag;
  return r.name.includes(tag) ? r.name : `${tag} - ${r.name}`;
}

const markerFor = (id) => `<!-- perpetual-fork:release-notes ${id} -->`;
const hasMarker = (release, id) => (release?.body || '').includes(markerFor(id));

// Each plan: { tag, id, name, prerelease, notes }
async function planFromReleases(releases) {
  const theirs = remoteTags(gh);
  const pending = [...remoteTags('origin')]
    .filter(([tag, sha]) => theirs.get(tag) !== sha)
    .map(([tag]) => tag)
    .filter((tag) => !hasMarker(releases.get(tag), tag))
    .filter((tag) => !updateOnly || releases.has(tag))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!pending.length) return [];

  const up = await upstreamReleases();
  const plans = [], without = [];
  for (const tag of pending) {
    // Fork-only rebuilds (v1.2.3-local, v1.2.3-local.1) use the notes of v1.2.3.
    const r = up.get(tag) || up.get(tag.replace(/-local(\.\d+)?$/, ''));
    if (!r?.body?.trim()) { without.push(tag); continue; }
    plans.push({
      tag, id: tag,
      name: titleFor(tag, r),
      prerelease: r.prerelease,
      notes: `Fork build of upstream [${r.tag_name}](${r.html_url}). Upstream release notes:\n\n---\n\n${linkRefs(r.body.replace(/\r\n/g, '\n').trim())}`,
    });
  }
  if (without.length) console.log(`No upstream release notes for ${without.length} tag(s): ${without.join(' ')}`);
  return plans;
}

function planFromCommits(releases) {
  // Read from origin: a checkout can hold a stale copy of a re-pointed tag.
  git('fetch', '--quiet', '--force', 'origin', 'refs/tags/*:refs/tags/*');
  const ours = [...remoteTags('origin').keys()]
    .map((tag) => ({ tag, sha: /^Upstream: ([0-9a-f]{40})$/m.exec(git('for-each-ref', `refs/tags/${tag}`, '--format=%(contents)'))?.[1] }))
    .filter((t) => t.sha)
    .sort((a, b) => (a.tag < b.tag ? -1 : 1));
  const plans = [];
  ours.forEach(({ tag, sha }, i) => {
    const id = `${tag} ${sha}`; // the SHA is part of the id: a tag can be re-pointed
    if (hasMarker(releases.get(tag), id) || (updateOnly && !releases.has(tag))) return;
    const prev = ours[i - 1]?.sha;
    const head = `Fork build of upstream [${sha.slice(0, 8)}](${gh}/commit/${sha}).`;
    let notes = `${head} This is the first tag the fork published.`;
    if (prev) {
      const commits = git('log', '--no-merges', '--format=%H%x09%s', `${prev}..${sha}`).split('\n').filter(Boolean);
      const list = commits.map((l) => {
        const [h, subject] = l.split('\t');
        // Escape brackets and HTML: subjects look like "[RedditBridge] Fix <title>".
        const text = subject.replace(/[[\]<>*_`]/g, '\\$&');
        return `- ${linkRefs(text)} ([${h.slice(0, 8)}](${gh}/commit/${h}))`;
      });
      notes = `${head} Upstream commits since ${ours[i - 1].tag} ([compare](${gh}/compare/${prev}...${sha})):\n\n${list.join('\n') || 'None.'}`;
    }
    plans.push({ tag, id, name: tag, prerelease: false, notes, replace: true });
  });
  return plans;
}

// sync-upstream.sh annotates a tag whose cherry-pick conflicts scripts/sync-resolve
// settled with an "Auto-resolved: <paths>" line. No human reviewed that build, so
// the release says so. Read through the API: a local clone may hold a stale tag.
async function autoResolvedNotice(tag, originTags, annotated) {
  if (!annotated.has(tag)) return '';
  const { message = '' } = await gitea('GET', `/git/tags/${originTags.get(tag)}`);
  const paths = /^Auto-resolved: (.+)$/m.exec(message)?.[1].trim().split(/\s+/);
  if (!paths) return '';
  return `> **Auto-resolved build.** The upstream sync settled cherry-pick conflicts in ${paths.map((p) => `\`${p}\``).join(', ')} with \`scripts/sync-resolve\`. No one reviewed this build by hand.\n\n`;
}

const releases = await giteaReleases();
const plans = source === 'commits' ? planFromCommits(releases) : await planFromReleases(releases);
const originTags = plans.length ? remoteTags('origin') : new Map();
const annotated = plans.length ? annotatedTags('origin') : new Set();

for (const p of plans) {
  p.notes = (await autoResolvedNotice(p.tag, originTags, annotated)) + p.notes;
  const existing = releases.get(p.tag);
  // A body this script wrote for an older SHA of the tag is replaced whole.
  const stale = p.replace && existing?.body?.includes('<!-- perpetual-fork:release-notes ');
  const prior = existing && !stale ? existing.body?.trim() : '';
  const body = `${prior ? `${prior}\n\n` : ''}${p.notes}\n\n${markerFor(p.id)}\n`;
  const [method, path, payload] = existing
    ? ['PATCH', `/releases/${existing.id}`, { body }]
    : ['POST', '/releases', { tag_name: p.tag, name: p.name, body, prerelease: p.prerelease }];
  if (dryRun) console.log(JSON.stringify({ method, path, tag: p.tag, ...payload }));
  else {
    await gitea(method, path, payload);
    console.log(`${existing ? 'Updated' : 'Created'} release ${p.tag}`);
  }
}
console.log(`${plans.length} release(s) ${dryRun ? 'planned' : 'written'}.`);

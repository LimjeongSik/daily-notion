#!/usr/bin/env node
// 데일리 로그 작성에 필요한 "사실"만 모아 JSON으로 출력한다.
//
//   node facts.mjs [--date D | --from D --to D] [--fetch] [--no-github] [--cwd PATH]
//       → 사실 수집. 날짜를 주지 않으면 오늘. 기간은 최대 92일.
//         --fetch     먼저 git fetch --all로 다른 기기에서 푸시한 커밋까지 받아 온다
//         --no-github gh로 PR을 조회하지 않는다 (기본은 gh가 있고 GitHub 저장소면 조회)
//   node facts.mjs map <key> <projectUrl> <projectName>   → 저장소↔Notion 프로젝트 매핑 저장
//   node facts.mjs maps                                    → 저장된 매핑 출력
//
// 매핑 파일: ${CLAUDE_CONFIG_DIR:-~/.claude}/daily-notion/projects.json
// 키는 git remote의 "owner/repo"(소문자). remote가 없으면 저장소 폴더 이름.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const MAP_PATH = join(
  process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  'daily-notion',
  'projects.json',
);
const MAX_DAYS = 92;
const MAX_COMMITS = 400;

// 회고에 올릴 가치가 낮은 커밋. 지우지 않고 noise로 표시만 한다.
const NOISE = [
  /^merge\b/i,
  /^(chore|style|ci|build)(\(.+\))?!?:/i,
  /\b(lint|prettier|format(ting)?|typo|오타|bump|version|버전)\b/i,
  /^wip\b/i,
  /^revert\b/i,
];

function run(cmd, args, cwd, timeout = 30000) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
      maxBuffer: 32 * 1024 * 1024,
    }).trim();
  } catch {
    return null;
  }
}
const git = (cwd, args, timeout) => run('git', args, cwd, timeout);

function loadMaps() {
  try {
    return JSON.parse(readFileSync(MAP_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function saveMaps(maps) {
  mkdirSync(dirname(MAP_PATH), { recursive: true });
  writeFileSync(MAP_PATH, `${JSON.stringify(maps, null, 2)}\n`);
}

const pad = (n) => String(n).padStart(2, '0');
const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => localDate(new Date());

function daysBetween(from, to) {
  const a = new Date(`${from}T00:00:00`);
  const b = new Date(`${to}T00:00:00`);
  return Math.round((b - a) / 86400000) + 1;
}

function parseRemote(url) {
  if (!url) return null;
  const m = url.match(/^(?:https?:\/\/|git@|ssh:\/\/git@)([^/:]+)[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (!m) return null;
  return { host: m[1], owner: m[2], repo: m[3], key: `${m[2]}/${m[3]}`.toLowerCase() };
}

// 경로를 상위 2단계로 묶어 "어느 영역을 건드렸는지"만 남긴다.
function area(path) {
  const parts = path.split('/');
  return parts.length <= 2 ? parts[0] : parts.slice(0, 2).join('/');
}

function topAreas(paths, limit = 6) {
  const counts = new Map();
  for (const p of paths) {
    if (!p) continue;
    const a = area(p);
    counts.set(a, (counts.get(a) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, limit)
    .map(([dir, files]) => ({ dir, files }));
}

function short(text, max) {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

function progressNextTasks(root) {
  const rel = process.env.DOCS_PROGRESS_PATH || 'docs/PROGRESS.md';
  const file = join(root, rel);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8');
  const section = text.split(/^##\s+/m).find((s) => /^8\./.test(s));
  if (!section) return { path: rel, nextTasks: [] };
  // 최상위 목록 항목만 한 줄씩 가져온다. 줄바꿈된 이어지는 줄·하위 제목은 버린다.
  const tasks = section
    .split('\n')
    .slice(1)
    .filter((l) => /^(?:[-*]|\d+\.)\s+/.test(l))
    .map((l) =>
      l
        .replace(/^(?:[-*]|\d+\.)\s+(\[.\]\s*)?/, '')
        .replace(/\*\*|`/g, '')
        .trim(),
    )
    .filter((l) => l && l !== '없음')
    .map((l) => short(l, 120))
    .slice(0, 10);
  return { path: rel, nextTasks: tasks };
}

// git log 한 번으로 기간 안의 커밋을 본문·변경 통계와 함께 읽는다.
function readCommits(root, from, to, email) {
  const args = [
    'log',
    '--all',
    '--no-merges',
    `--since=${from} 00:00:00`,
    `--until=${to} 23:59:59`,
    '--date=format:%Y-%m-%d %H:%M',
    '--format=%x1e%h%x1f%H%x1f%ad%x1f%s%x1f%b%x1f',
    '--shortstat',
  ];
  if (email) args.push(`--author=${email}`);
  const raw = git(root, args, 60000) || '';
  const commits = [];
  const seen = new Set();
  for (const rec of raw.split('\x1e')) {
    if (!rec.trim()) continue;
    const [hash, sha, ad, subject, body = '', tail = ''] = rec.split('\x1f');
    const [date, time] = ad.split(' ');
    const dedupe = `${date}\t${subject}`;
    if (seen.has(dedupe)) continue; // 리베이스·체리픽으로 같은 커밋이 여러 브랜치에 있을 때
    seen.add(dedupe);
    const stat = tail.match(/(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/);
    const bodyLines = body
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !/^(co-authored-by|signed-off-by|🤖|generated with)/i.test(l));
    commits.push({
      hash,
      sha,
      date,
      time,
      subject,
      body: bodyLines.length ? short(bodyLines.slice(0, 3).join(' / '), 200) : '',
      files: stat ? Number(stat[1]) : 0,
      added: stat?.[2] ? Number(stat[2]) : 0,
      removed: stat?.[3] ? Number(stat[3]) : 0,
      noise: NOISE.some((r) => r.test(subject)),
    });
  }
  return commits;
}

// gh로 기간에 걸친 내 PR을 읽고, PR에 속한 커밋 sha 목록도 받아 온다.
function readPullRequests(root, remote, from, to) {
  if (!remote || remote.host !== 'github.com') return { available: false, reason: 'GitHub 저장소가 아님' };
  if (!run('gh', ['--version'], root, 5000)) return { available: false, reason: 'gh가 설치되어 있지 않음' };
  const out = run(
    'gh',
    [
      'pr',
      'list',
      '--repo',
      `${remote.owner}/${remote.repo}`,
      '--author',
      '@me',
      '--state',
      'all',
      '--limit',
      '100',
      '--search',
      `updated:>=${from}`,
      '--json',
      'number,title,state,url,body,createdAt,mergedAt,closedAt,headRefName,isDraft',
    ],
    root,
    60000,
  );
  if (out === null) return { available: false, reason: 'gh 조회 실패 (로그인 또는 권한 확인)' };
  const inRange = (iso) => iso && localDate(new Date(iso)) >= from && localDate(new Date(iso)) <= to;
  // PR 목록에 commits를 함께 요청하면 GraphQL 한도를 넘으므로, 기간 안의 PR만 REST로 따로 받는다.
  const commitShas = (number) => {
    const shas = run(
      'gh',
      ['api', `repos/${remote.owner}/${remote.repo}/pulls/${number}/commits?per_page=100`, '--jq', '.[].sha'],
      root,
      30000,
    );
    return shas ? shas.split('\n').filter(Boolean) : [];
  };
  const prs = JSON.parse(out)
    .filter((p) => inRange(p.createdAt) || inRange(p.mergedAt) || inRange(p.closedAt) || p.state === 'OPEN')
    .slice(0, 30)
    .map((p) => ({
      number: p.number,
      title: p.title,
      state: p.isDraft ? 'DRAFT' : p.state,
      url: p.url,
      branch: p.headRefName,
      body: p.body ? short(p.body.replace(/<!--[\s\S]*?-->/g, ''), 300) : '',
      created: p.createdAt ? localDate(new Date(p.createdAt)) : null,
      merged: p.mergedAt ? localDate(new Date(p.mergedAt)) : null,
      shas: commitShas(p.number),
    }));
  return { available: true, prs };
}

function collect({ from, to, cwd, fetch, github }) {
  const out = {
    from,
    to,
    mapFile: MAP_PATH,
    repo: null,
    github: null,
    days: [],
    openPullRequests: [],
    uncommitted: null,
    progress: null,
    mapping: null,
    truncated: false,
  };

  const root = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) return out;

  const remoteUrl = git(root, ['remote', 'get-url', 'origin']);
  const remote = parseRemote(remoteUrl);
  const key = remote?.key || basename(root).toLowerCase();
  out.repo = { root, key, remote: remoteUrl, branch: git(root, ['branch', '--show-current']) };
  const webBase = remote?.host === 'github.com' ? `https://github.com/${remote.owner}/${remote.repo}` : null;

  if (fetch && remoteUrl) {
    out.repo.fetched = git(root, ['fetch', '--all', '--prune', '--quiet'], 90000) !== null;
  }

  const email = git(root, ['config', 'user.email']);
  let commits = readCommits(root, from, to, email);
  if (commits.length > MAX_COMMITS) {
    commits = commits.slice(0, MAX_COMMITS);
    out.truncated = true;
  }

  // PR 정보로 커밋에 "어느 PR의 작업인지"를 붙인다.
  const prInfo = github ? readPullRequests(root, remote, from, to) : { available: false, reason: '--no-github' };
  out.github = { available: prInfo.available, reason: prInfo.reason };
  const prBySha = new Map();
  for (const pr of prInfo.prs || []) for (const sha of pr.shas) prBySha.set(sha, pr);

  const byDate = new Map();
  for (const c of commits) {
    const pr = prBySha.get(c.sha);
    const item = {
      hash: c.hash,
      time: c.time,
      subject: c.subject,
      ...(c.body && { body: c.body }),
      files: c.files,
      lines: `+${c.added} -${c.removed}`,
      ...(pr && { pr: pr.number }),
      ...(webBase && { url: `${webBase}/commit/${c.sha}` }),
    };
    if (!byDate.has(c.date)) byDate.set(c.date, { commits: [], noiseCommits: [], hashes: [] });
    const day = byDate.get(c.date);
    (c.noise ? day.noiseCommits : day.commits).push(item);
    day.hashes.push(c.hash);
  }

  const prsForDay = (date) =>
    (prInfo.prs || [])
      .filter((p) => p.created === date || p.merged === date)
      .map(({ shas, ...p }) => ({ ...p, event: p.merged === date ? 'merged' : 'opened' }));

  const dates = new Set([...byDate.keys(), ...(prInfo.prs || []).flatMap((p) => [p.created, p.merged])]);
  for (const date of [...dates].filter((d) => d && d >= from && d <= to).sort()) {
    const day = byDate.get(date) || { commits: [], noiseCommits: [], hashes: [] };
    day.commits.sort((a, b) => a.time.localeCompare(b.time));
    day.noiseCommits.sort((a, b) => a.time.localeCompare(b.time));
    const files = day.hashes.length ? git(root, ['show', '--name-only', '--format=', ...day.hashes]) || '' : '';
    const times = [...day.commits, ...day.noiseCommits].map((c) => c.time).sort();
    out.days.push({
      date,
      commits: day.commits,
      noiseCommits: day.noiseCommits,
      pullRequests: prsForDay(date),
      areas: topAreas(files.split('\n')),
      ...(times.length && { span: { first: times[0], last: times[times.length - 1] } }),
    });
  }

  out.openPullRequests = (prInfo.prs || [])
    .filter((p) => p.state === 'OPEN' || p.state === 'DRAFT')
    .map(({ shas, body, ...p }) => p);

  // 커밋하지 않은 변경과 PROGRESS는 "지금" 상태라서 기간이 오늘을 포함할 때만 본다.
  if (to >= today()) {
    const status = git(root, ['status', '--porcelain']) || '';
    const changed = status.split('\n').filter(Boolean).map((l) => l.slice(3));
    out.uncommitted = { count: changed.length, areas: topAreas(changed, 4) };
    out.progress = progressNextTasks(root);
  }

  out.mapping = loadMaps()[key] || null;
  return out;
}

const argv = process.argv.slice(2);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

if (argv[0] === 'map') {
  const [, key, url, ...name] = argv;
  if (!key || !url) {
    console.error('사용법: facts.mjs map <key> <projectUrl> <projectName>');
    process.exit(1);
  }
  const maps = loadMaps();
  maps[key.toLowerCase()] = { url, name: name.join(' ') };
  saveMaps(maps);
  console.log(JSON.stringify({ saved: key.toLowerCase(), ...maps[key.toLowerCase()], file: MAP_PATH }));
} else if (argv[0] === 'maps') {
  console.log(JSON.stringify({ file: MAP_PATH, maps: loadMaps() }, null, 2));
} else {
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const date = opt('--date');
  const from = opt('--from') || date || today();
  const to = opt('--to') || date || (opt('--from') ? today() : from);
  for (const d of [from, to]) {
    if (!isDate(d)) {
      console.error(`날짜 형식이 잘못됐다: ${d} (YYYY-MM-DD)`);
      process.exit(1);
    }
  }
  if (from > to) {
    console.error(`시작일이 종료일보다 늦다: ${from} > ${to}`);
    process.exit(1);
  }
  if (daysBetween(from, to) > MAX_DAYS) {
    console.error(`기간은 최대 ${MAX_DAYS}일이다: ${from} ~ ${to}. 나눠서 실행한다.`);
    process.exit(1);
  }
  const result = collect({
    from,
    to,
    cwd: opt('--cwd') || process.cwd(),
    fetch: argv.includes('--fetch'),
    github: !argv.includes('--no-github'),
  });
  console.log(JSON.stringify(result, null, 2));
}

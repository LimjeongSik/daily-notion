#!/usr/bin/env node
// 일지 작성에 필요한 "사실"만 모아 JSON으로 출력한다.
//
//   node facts.mjs [--date D | --from D --to D] [--fetch] [--no-github] [--cwd PATH]
//       → 사실 수집. 날짜를 주지 않으면 오늘. 기간은 최대 92일. 종료일이 미래면 오늘로 줄인다.
//         --fetch     먼저 git fetch --all로 다른 기기에서 푸시한 커밋까지 받아 온다
//         --no-github gh로 PR을 조회하지 않는다 (기본은 gh가 있고 GitHub 저장소면 조회)
//   node facts.mjs config                                  → 합친 설정, 비어 있는 필수 항목, 오늘 날짜·시간대 출력
//   모든 명령에 --pretty를 붙이면 들여쓴 JSON으로 출력한다 (기본은 한 줄)
//   node facts.mjs map <key> <projectUrl> <projectName>   → 저장소↔Notion 프로젝트 매핑 저장
//   node facts.mjs maps                                    → 저장된 매핑 출력
//
// 설정: 플러그인 기본값(../config.json) 위에 사용자 설정을 덮어쓴다.
//   사용자 설정: ${CLAUDE_CONFIG_DIR:-~/.claude}/daily-notion/config.json  (Notion ID, 작성자 이메일, 시간대)
//   매핑 파일:   ${CLAUDE_CONFIG_DIR:-~/.claude}/daily-notion/projects.json
// 매핑 키는 git remote의 "owner/repo"(소문자). remote가 없으면 저장소 폴더 이름.
//
// 날짜 기준: 모든 날짜는 설정의 timezone(없으면 실행 환경의 시간대)으로 계산한다.
//   커밋은 작성일(author date), PR은 생성·머지 시각을 기준으로 날짜를 나눈다.

import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const USER_DIR = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'daily-notion');
const MAP_PATH = join(USER_DIR, 'projects.json');
const USER_CONFIG_PATH = join(USER_DIR, 'config.json');
const DEFAULT_CONFIG_PATH = resolve(here, '../config.json');
const MAX_DAYS = 92;
const MAX_COMMITS = 400;
const PR_LIST_LIMIT = 500;
const PR_COMMIT_LOOKUPS = 100;
const PR_CONCURRENCY = 4;

// 잡음 후보. 접두사는 분류 힌트일 뿐이라, IMPORTANT에 걸리면 잡음으로 보지 않는다.
const NOISE_RULES = [
  [/^merge\b/i, 'merge'],
  [/^wip\b/i, 'wip'],
  [/^style(\(.+\))?!?:/i, 'style'],
  [/\b(lint|prettier|format(ting)?|typo)\b|오타|린트|포맷/i, 'format'],
  [/\bbump\b|버전\s*(올림|업)/i, 'version'],
  [/^(chore|ci|build)(\(.+\))?!?:/i, 'chore'],
];
// 보안·배포·장애 대응·되돌리기는 접두사와 상관없이 내용으로 판단해야 하는 작업이다.
const IMPORTANT = [
  [/secur|vuln|\bcve-|\bxss\b|csrf|inject|leak|보안|취약|유출/i, 'security'],
  [/\brelease\b|deploy|배포|릴리스/i, 'release'],
  [/hotfix|incident|outage|rollback|장애|복구|롤백/i, 'incident'],
  [/^revert\b|되돌/i, 'revert'],
];

function run(cmd, args, cwd, timeout = 30000) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
  } catch {
    return null;
  }
}
const git = (cwd, args, timeout) => run('git', args, cwd, timeout);

// 비동기 실행. 실패를 빈 결과로 바꾸지 않고 { ok: false, error }로 돌려준다.
function exec(cmd, args, { cwd, timeout = 30000, input } = {}) {
  return new Promise((done) => {
    const child = execFile(
      cmd,
      args,
      { cwd, encoding: 'utf8', timeout, maxBuffer: 256 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const why = err.killed ? `시간 초과 (${timeout / 1000}초)` : err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? '출력이 너무 큼' : String(stderr || err.message).trim().split('\n').pop();
          done({ ok: false, error: `${cmd} ${args[0]} 실패: ${why}` });
        } else done({ ok: true, stdout: stdout.trim() });
      },
    );
    if (input !== undefined) {
      // git이 입력을 다 읽기 전에 끝나면 EPIPE가 난다. 실패는 위 콜백이 종료 코드로 알리므로 여기서는 삼킨다.
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

// 작업 목록을 동시에 limit개씩 실행하고, 결과는 원래 순서로 돌려준다.
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(obj, null, 2)}\n`);
}

// 기본값 위에 사용자 설정을 한 단계 깊이까지 덮어쓴다 (data_sources, limits는 키 단위로 합친다).
function loadConfig() {
  const base = readJson(DEFAULT_CONFIG_PATH, {});
  const user = readJson(USER_CONFIG_PATH, {});
  const merged = { ...base };
  for (const [k, v] of Object.entries(user)) {
    merged[k] = v && typeof v === 'object' && !Array.isArray(v) ? { ...(base[k] || {}), ...v } : v;
  }
  const missing = ['projects', 'todos', 'logs']
    .filter((k) => !merged.data_sources?.[k])
    .map((k) => `data_sources.${k}`);
  return { config: merged, file: USER_CONFIG_PATH, exists: existsSync(USER_CONFIG_PATH), missing };
}

const pad = (n) => String(n).padStart(2, '0');
const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => localDate(new Date());

function isDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function shiftDate(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function daysBetween(from, to) {
  const ms = (s) => Date.UTC(...s.split('-').map((n, i) => Number(n) - (i === 1 ? 1 : 0)));
  return Math.round((ms(to) - ms(from)) / 86400000) + 1;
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

function classify(subject, body) {
  const text = `${subject}\n${body}`;
  const hints = IMPORTANT.filter(([r]) => r.test(text)).map(([, h]) => h);
  const noise = hints.length ? null : NOISE_RULES.find(([r]) => r.test(subject))?.[1] || null;
  return { hints, noise };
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

// 커밋은 세 번의 git 호출로 읽는다.
// 1) 모든 브랜치의 커밋 목록(작성일·작성자·제목)을 diff 없이 읽고, 작성일과 작성자 이메일로 직접 거른다.
//    --since/--until은 커밋일(committer date) 기준이고 이력을 중간에 끊을 수 있어, 작성일 기준 수집을 보장하지 못한다.
// 2) 고른 커밋의 본문과 변경 통계, 3) 변경 파일 목록을 SHA를 넘겨 한 번씩 읽는다.
async function readCommits(root, from, to, authors) {
  const list = await exec(
    'git',
    ['log', '--all', '--no-merges', '--date=format-local:%Y-%m-%d %H:%M', '--format=%H%x1f%h%x1f%ad%x1f%at%x1f%ae%x1f%s'],
    { cwd: root, timeout: 120000 },
  );
  if (!list.ok) return { error: list.error };

  const picked = [];
  for (const line of list.stdout.split('\n')) {
    if (!line) continue;
    const [sha, hash, ad, at, ae = '', subject = ''] = line.split('\x1f');
    if (!authors.has(ae.toLowerCase())) continue;
    const [date, time] = ad.split(' ');
    if (date < from || date > to) continue;
    picked.push({ sha, hash, date, time, at, ae: ae.toLowerCase(), subject });
  }

  // 리베이스·체리픽으로 복사된 커밋은 작성 시각(초)·작성자·제목이 같다. 그런 후보끼리만 patch-id로
  // 변경 내용까지 같은지 확인해서, 내용이 같을 때만 한 번으로 센다.
  const groups = new Map();
  for (const c of picked) {
    const key = `${c.at}\t${c.ae}\t${c.subject}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const suspects = [...groups.values()].filter((g) => g.length > 1).flat();
  const patchIds = new Map();
  if (suspects.length) {
    const diff = await exec('git', ['show', '--format=commit %H', ...suspects.map((c) => c.sha)], { cwd: root, timeout: 60000 });
    const ids = diff.ok ? await exec('git', ['patch-id', '--stable'], { cwd: root, input: `${diff.stdout}\n` }) : diff;
    if (!ids.ok) return { error: ids.error };
    for (const line of ids.stdout.split('\n')) {
      const [pid, sha] = line.split(' ');
      if (pid && sha) patchIds.set(sha, pid);
    }
  }
  const seen = new Set();
  const commits = [];
  for (const c of picked) {
    const pid = patchIds.get(c.sha);
    if (pid) {
      const copyKey = `${c.at}\t${c.ae}\t${c.subject}\t${pid}`;
      if (seen.has(copyKey)) continue;
      seen.add(copyKey);
    }
    commits.push(c);
  }
  const truncated = commits.length > MAX_COMMITS;
  const kept = truncated ? commits.slice(0, MAX_COMMITS) : commits;
  if (!kept.length) return { commits: [], truncated, filesBySha: new Map() };

  const shas = `${kept.map((c) => c.sha).join('\n')}\n`;
  const [detail, names] = await Promise.all([
    exec('git', ['log', '--no-walk=unsorted', '--stdin', '--format=%x1e%H%x1f%b%x1f', '--shortstat'], { cwd: root, timeout: 120000, input: shas }),
    exec('git', ['log', '--no-walk=unsorted', '--stdin', '--format=%x1e%H', '--name-only'], { cwd: root, timeout: 120000, input: shas }),
  ]);
  if (!detail.ok) return { error: detail.error };
  if (!names.ok) return { error: names.error };

  const detailBySha = new Map();
  for (const rec of detail.stdout.split('\x1e')) {
    if (!rec.trim()) continue;
    const [sha, body = '', tail = ''] = rec.split('\x1f');
    detailBySha.set(sha, { body, tail });
  }
  const filesBySha = new Map();
  for (const rec of names.stdout.split('\x1e')) {
    if (!rec.trim()) continue;
    const [sha, ...files] = rec.split('\n');
    filesBySha.set(sha.trim(), files.filter(Boolean));
  }

  return {
    truncated,
    filesBySha,
    commits: kept.map((c) => {
      const { body = '', tail = '' } = detailBySha.get(c.sha) || {};
      const stat = tail.match(/(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/);
      const bodyLines = body
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !/^(co-authored-by|signed-off-by|🤖|generated with)/i.test(l));
      const { hints, noise } = classify(c.subject, bodyLines.join('\n'));
      return {
        hash: c.hash,
        sha: c.sha,
        date: c.date,
        time: c.time,
        subject: c.subject,
        body: bodyLines.length ? short(bodyLines.slice(0, 3).join(' / '), 200) : '',
        files: stat ? Number(stat[1]) : 0,
        added: stat?.[2] ? Number(stat[2]) : 0,
        removed: stat?.[3] ? Number(stat[3]) : 0,
        hints,
        noise,
      };
    }),
  };
}

// gh로 기간에 걸친 내 PR을 읽고, PR에 속한 커밋 sha 목록도 받아 온다.
async function readPullRequests(root, remote, from, to) {
  if (!remote || remote.host !== 'github.com') return { available: false, reason: 'GitHub 저장소가 아님' };
  if (!run('gh', ['--version'], root, 5000)) return { available: false, reason: 'gh가 설치되어 있지 않음' };
  const repo = `${remote.owner}/${remote.repo}`;
  const listed = await exec(
    'gh',
    [
      'pr',
      'list',
      '--repo',
      repo,
      '--author',
      '@me',
      '--state',
      'all',
      '--limit',
      String(PR_LIST_LIMIT),
      '--search',
      `updated:>=${from}`,
      '--json',
      'number,title,state,url,body,createdAt,mergedAt,closedAt,headRefName,isDraft',
    ],
    { cwd: root, timeout: 90000 },
  );
  if (!listed.ok) return { available: false, reason: 'gh 조회 실패 (로그인 또는 권한 확인)' };
  const list = JSON.parse(listed.stdout);
  const errors = [];
  let truncated = list.length >= PR_LIST_LIMIT;
  if (truncated) errors.push(`PR 목록이 ${PR_LIST_LIMIT}개에서 잘림. 기간을 줄여 다시 실행`);

  const day = (iso) => (iso ? localDate(new Date(iso)) : null);
  const inRange = (iso) => iso && day(iso) >= from && day(iso) <= to;
  const selected = list.filter(
    (p) => inRange(p.createdAt) || inRange(p.mergedAt) || inRange(p.closedAt) || p.state === 'OPEN',
  );

  if (selected.length > PR_COMMIT_LOOKUPS) {
    truncated = true;
    errors.push(`PR ${selected.length}개 중 ${PR_COMMIT_LOOKUPS}개만 커밋을 연결함`);
  }
  // PR 목록에 commits를 함께 요청하면 GraphQL 한도를 넘으므로, 고른 PR만 REST로 페이지를 넘겨 가며 받는다.
  // 서로 독립된 조회라 PR_CONCURRENCY개씩 동시에 실행하고, 결과와 오류는 PR 순서대로 조립한다.
  const shaLists = await mapLimit(selected.slice(0, PR_COMMIT_LOOKUPS), PR_CONCURRENCY, (p) =>
    exec('gh', ['api', '--paginate', `repos/${repo}/pulls/${p.number}/commits?per_page=100`, '--jq', '.[].sha'], {
      cwd: root,
      timeout: 60000,
    }),
  );
  shaLists.forEach((r, i) => {
    if (!r.ok) errors.push(`PR #${selected[i].number} 커밋 조회 실패`);
  });
  const prs = selected.map((p, i) => ({
    number: p.number,
    title: p.title,
    state: p.isDraft ? 'DRAFT' : p.state,
    url: p.url,
    branch: p.headRefName,
    body: p.body ? short(p.body.replace(/<!--[\s\S]*?-->/g, ''), 300) : '',
    created: day(p.createdAt),
    merged: day(p.mergedAt),
    shas: shaLists[i]?.ok ? shaLists[i].stdout.split('\n').filter(Boolean) : null,
  }));
  return { available: true, truncated, errors, prs };
}

function authorEmails(root, config) {
  const list = Array.isArray(config.author_emails) ? config.author_emails : [];
  // user.email이 없으면 git이 호스트 이름으로 만든 이메일로 커밋하므로, 설정값 대신 실제로 쓰이는 작성자를 읽는다.
  const ident = git(root, ['var', 'GIT_AUTHOR_IDENT'])?.match(/<([^>]+)>/)?.[1];
  return new Set([...list, ...(ident ? [ident] : [])].map((e) => e.trim().toLowerCase()).filter(Boolean));
}

async function collect({ from, to, cwd, fetch, github, cfg, warnings }) {
  const out = {
    from,
    to,
    today: today(),
    includesToday: to >= today(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    configFile: cfg.file,
    configMissing: cfg.missing,
    config: cfg.config,
    mapFile: MAP_PATH,
    repo: null,
    authors: [],
    github: null,
    days: [],
    openPullRequests: [],
    uncommitted: null,
    progress: null,
    mapping: null,
    truncated: false,
    gitError: null,
    warnings,
  };

  const root = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) {
    warnings.push('git 저장소 밖에서 실행됨. 대화와 사용자 진술로만 기록');
    return out;
  }

  const remoteUrl = git(root, ['remote', 'get-url', 'origin']);
  const remote = parseRemote(remoteUrl);
  const key = remote?.key || basename(root).toLowerCase();
  out.repo = { root, key, remote: remoteUrl, branch: git(root, ['branch', '--show-current']) };
  const webBase = remote?.host === 'github.com' ? `https://github.com/${remote.owner}/${remote.repo}` : null;

  if (fetch && remoteUrl) {
    out.repo.fetched = git(root, ['fetch', '--all', '--prune', '--quiet'], 90000) !== null;
  }

  const authors = authorEmails(root, cfg.config);
  out.authors = [...authors];
  if (!authors.size) {
    warnings.push('작성자 이메일이 없어 커밋을 수집하지 않음. git config user.email 또는 설정의 author_emails를 지정');
  }
  // 커밋과 PR은 서로 독립이라 fetch가 끝난 뒤 동시에 읽고, 둘 다 끝난 다음에 조합한다.
  const [commitInfo, prInfo] = await Promise.all([
    authors.size ? readCommits(root, from, to, authors) : { commits: [], truncated: false, filesBySha: new Map() },
    github ? readPullRequests(root, remote, from, to) : { available: false, reason: '--no-github' },
  ]);
  // git이 실패하면 "커밋 없음"과 구분되도록 오류로 알린다.
  if (commitInfo.error) {
    out.gitError = commitInfo.error;
    warnings.push(`커밋 수집 실패: ${commitInfo.error}. 커밋 기록이 비어 보여도 작업이 없었던 것이 아님`);
  }
  const commits = commitInfo.commits || [];
  const filesBySha = commitInfo.filesBySha || new Map();
  out.truncated = !!commitInfo.truncated;

  // PR 정보로 커밋에 "어느 PR의 작업인지"를 붙인다.
  out.github = {
    available: prInfo.available,
    ...(prInfo.reason && { reason: prInfo.reason }),
    ...(prInfo.available && { truncated: prInfo.truncated, errors: prInfo.errors }),
  };
  const prBySha = new Map();
  for (const pr of prInfo.prs || []) for (const sha of pr.shas || []) prBySha.set(sha, pr);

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
      ...(c.hints.length && { hints: c.hints }),
      ...(c.noise && { noiseReason: c.noise }),
      ...(pr && { pr: pr.number }),
      ...(webBase && { url: `${webBase}/commit/${c.sha}` }),
    };
    if (!byDate.has(c.date)) byDate.set(c.date, { commits: [], noiseCommits: [], files: [] });
    const d = byDate.get(c.date);
    (c.noise ? d.noiseCommits : d.commits).push(item);
    d.files.push(...(filesBySha.get(c.sha) || []));
  }

  const prsForDay = (date) =>
    (prInfo.prs || [])
      .filter((p) => p.created === date || p.merged === date)
      .map(({ shas, ...p }) => ({ ...p, event: p.merged === date ? 'merged' : 'opened' }));

  const dates = new Set([...byDate.keys(), ...(prInfo.prs || []).flatMap((p) => [p.created, p.merged])]);
  for (const date of [...dates].filter((d) => d && d >= from && d <= to).sort()) {
    const d = byDate.get(date) || { commits: [], noiseCommits: [], files: [] };
    d.commits.sort((a, b) => a.time.localeCompare(b.time));
    d.noiseCommits.sort((a, b) => a.time.localeCompare(b.time));
    const times = [...d.commits, ...d.noiseCommits].map((c) => c.time).sort();
    out.days.push({
      date,
      commits: d.commits,
      noiseCommits: d.noiseCommits,
      pullRequests: prsForDay(date),
      areas: topAreas(d.files),
      ...(times.length && { span: { first: times[0], last: times[times.length - 1] } }),
    });
  }

  out.openPullRequests = (prInfo.prs || [])
    .filter((p) => p.state === 'OPEN' || p.state === 'DRAFT')
    .map(({ shas, body, ...p }) => p);

  // 커밋하지 않은 변경과 PROGRESS는 "지금" 상태라서 기간이 오늘을 포함할 때만 본다.
  if (out.includesToday) {
    const status = git(root, ['status', '--porcelain']) || '';
    const changed = status.split('\n').filter(Boolean).map((l) => l.slice(3));
    out.uncommitted = { count: changed.length, areas: topAreas(changed, 4) };
    out.progress = progressNextTasks(root);
  }

  out.mapping = readJson(MAP_PATH, {})[key] || null;
  return out;
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

// 시간대는 날짜 계산보다 먼저 정한다. git의 format-local도 같은 TZ를 물려받는다.
const cfg = loadConfig();
if (cfg.config.timezone) process.env.TZ = cfg.config.timezone;

// 기본은 한 줄 JSON(도구 출력 토큰 절약). 사람이 읽을 때는 --pretty.
const pretty = process.argv.includes('--pretty');
const argv = process.argv.slice(2).filter((a) => a !== '--pretty');
const print = (obj) => console.log(pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj));

if (argv[0] === 'map') {
  const [, key, url, ...name] = argv;
  if (!key || !url) fail('사용법: facts.mjs map <key> <projectUrl> <projectName>');
  const maps = readJson(MAP_PATH, {});
  maps[key.toLowerCase()] = { url, name: name.join(' ') };
  writeJson(MAP_PATH, maps);
  print({ saved: key.toLowerCase(), ...maps[key.toLowerCase()], file: MAP_PATH });
} else if (argv[0] === 'maps') {
  print({ file: MAP_PATH, maps: readJson(MAP_PATH, {}) });
} else if (argv[0] === 'config') {
  print({ ...cfg, today: today(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
} else {
  const VALUE_FLAGS = ['--date', '--from', '--to', '--cwd'];
  const BOOL_FLAGS = ['--fetch', '--no-github'];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_FLAGS.includes(a)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) fail(`${a}에 값이 없다`);
      opts[a] = v;
      i++;
    } else if (BOOL_FLAGS.includes(a)) {
      opts[a] = true;
    } else {
      fail(`알 수 없는 인자: ${a}`);
    }
  }
  if (opts['--date'] && (opts['--from'] || opts['--to'])) fail('--date와 --from/--to는 함께 쓰지 않는다');
  if (opts['--to'] && !opts['--from']) fail('--to는 --from과 함께 쓴다');

  const now = today();
  const from = opts['--from'] || opts['--date'] || now;
  let to = opts['--to'] || opts['--date'] || (opts['--from'] ? now : from);
  for (const d of [from, to]) {
    if (!isDate(d)) fail(`날짜가 잘못됐다: ${d} (실제 있는 날짜를 YYYY-MM-DD로)`);
  }
  if (from > now) fail(`미래 날짜는 기록하지 않는다: ${from} (오늘 ${now})`);
  const warnings = [];
  if (to > now) {
    warnings.push(`종료일 ${to}이 미래라 오늘(${now})까지만 수집함`);
    to = now;
  }
  if (from > to) fail(`시작일이 종료일보다 늦다: ${from} > ${to}`);
  if (daysBetween(from, to) > MAX_DAYS) fail(`기간은 최대 ${MAX_DAYS}일이다: ${from} ~ ${to}. 나눠서 실행한다.`);

  const result = await collect({
    from,
    to,
    cwd: opts['--cwd'] || process.cwd(),
    fetch: !!opts['--fetch'],
    github: !opts['--no-github'],
    cfg,
    warnings,
  });
  print(result);
}

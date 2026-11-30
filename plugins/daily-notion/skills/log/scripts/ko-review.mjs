#!/usr/bin/env node
// 한국어 초안을 Codex에게 검토받아 문장별 수정 제안을 JSON으로 출력한다.
//
//   node ko-review.mjs <초안 파일> [--kind log|doc] [--timeout 초]
//
// - Codex는 읽기 전용 샌드박스에서 돌고, 파일을 고치지 않는다. 제안만 돌려준다.
// - 기준 문서: ../references/korean-writing.md (로그), 문서용은 같은 문서의 원칙을 쓰되 문체 규칙을 완화한다.
// - codex가 없거나 실패하면 {"available": false, "reason": ...}를 출력하고 0으로 끝난다.
//   호출한 쪽은 그때 기준 문서만으로 직접 검수한다.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const RULES = resolve(here, '../references/korean-writing.md');

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['original', 'suggestion', 'problem', 'meaning_risk'],
        properties: {
          original: { type: 'string', description: '초안에 있는 문장 또는 구절을 그대로 복사' },
          suggestion: { type: 'string', description: '고친 문장' },
          problem: { type: 'string', description: '무엇이 어색한지 한 줄 (예: 번역투, 구호식 나열, 지나친 압축)' },
          meaning_risk: {
            type: 'string',
            enum: ['none', 'possible'],
            description: '고치면서 사실(완료 여부, 수치, 범위, 원인, 주체)이 바뀔 위험이 있으면 possible',
          },
        },
      },
    },
  },
};

function print(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

// 임시 폴더를 만들기 전에만 쓴다. 만든 뒤에는 print로 출력하고 finally에서 지운다.
function out(obj) {
  print(obj);
  process.exit(0);
}

const argv = process.argv.slice(2);
const file = argv.find((a) => !a.startsWith('--') && argv[argv.indexOf(a) - 1] !== '--kind' && argv[argv.indexOf(a) - 1] !== '--timeout');
const opt = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
};
const kind = opt('--kind', 'log');
const timeoutSec = Number(opt('--timeout', '240'));

if (!file || !existsSync(file)) {
  console.error('사용법: ko-review.mjs <초안 파일> [--kind log|doc] [--timeout 초]');
  process.exit(1);
}

try {
  execFileSync('codex', ['--version'], { stdio: 'ignore', timeout: 10000 });
} catch {
  out({ available: false, reason: 'codex CLI가 설치되어 있지 않음' });
}

const draft = readFileSync(file, 'utf8');
const rules = readFileSync(RULES, 'utf8');
const work = mkdtempSync(join(tmpdir(), 'ko-review-'));
const schemaPath = join(work, 'schema.json');
const resultPath = join(work, 'result.json');
writeFileSync(schemaPath, JSON.stringify(SCHEMA));

const styleNote =
  kind === 'log'
    ? '초안은 개발자의 업무 로그다. 목록 항목은 개조식(~함, ~음, 명사형)이 맞는 문체다. 높임말로 바꾸라고 하지 마라.'
    : '초안은 개발 도구의 설명 문서(README 등)다. 본문은 "~합니다" 체가 맞다. 기준 문서 2절의 개조식 규칙은 적용하지 말고, 나머지 원칙(의미 보존, 번역투, 비유, 압축, 개발 용어, 표기)을 적용한다.';

const prompt = `너는 한국어 문장 검수자다. 아래 [기준]에 따라 [초안]에서 어색하거나 부자연스러운 한국어만 찾아라.

규칙:
- ${styleNote}
- 가장 중요한 것은 의미 보존이다. 완료 여부, 수치, 범위, 원인, 행동 주체를 바꾸는 제안은 하지 마라. 바뀔 위험이 조금이라도 있으면 meaning_risk를 possible로 표시하라.
- 개발자가 실제로 쓰는 용어(PR, 커밋, 머지, 배포, API, 캐시, 리팩터링 등)는 우리말로 바꾸지 마라.
- 코드 블록, 인라인 코드, URL, 명령어, 파일 경로, 표의 구분선은 검토하지 마라.
- 이미 자연스러운 문장은 지적하지 마라. 취향 차이 수준의 수정도 하지 마라. 확실히 어색한 것만 지적하라.
- original에는 초안의 문장이나 구절을 한 글자도 바꾸지 말고 그대로 복사하라. 찾아 바꾸기에 쓰인다.
- 지적할 것이 없으면 findings를 빈 배열로 돌려라.

[기준]
${rules}

[초안]
${draft}`;

try {
  execFileSync(
    'codex',
    [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '--sandbox',
      'read-only',
      '--output-schema',
      schemaPath,
      '-o',
      resultPath,
      '-',
    ],
    { input: prompt, cwd: work, stdio: ['pipe', 'ignore', 'pipe'], timeout: timeoutSec * 1000, maxBuffer: 16 * 1024 * 1024 },
  );
  const result = JSON.parse(readFileSync(resultPath, 'utf8'));
  // 초안에 실제로 있는 구절만 남긴다. Codex가 원문을 바꿔 적은 제안은 찾아 바꾸기에 쓸 수 없다.
  const findings = (result.findings || []).filter((f) => f.original && f.original !== f.suggestion);
  const usable = findings.filter((f) => draft.includes(f.original));
  print({
    available: true,
    findings: usable,
    dropped: findings.length - usable.length,
  });
} catch (err) {
  // codex는 받은 프롬프트를 stderr에 다시 찍으므로, 그대로 옮기면 초안이 이유에 섞인다. 오류 줄만 고른다.
  const timedOut = err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM';
  const errLines = String(err.stderr || err.message || err)
    .split('\n')
    .filter((l) => /error|fail|denied|unauthori[sz]ed|login|오류|실패/i.test(l))
    .slice(-2)
    .join(' / ');
  const reason = timedOut ? `시간 초과 (${timeoutSec}초)` : errLines.slice(0, 300) || '원인 불명 (codex 종료 코드 확인 필요)';
  print({ available: false, reason: `codex 실행 실패: ${reason}` });
} finally {
  rmSync(work, { recursive: true, force: true });
}

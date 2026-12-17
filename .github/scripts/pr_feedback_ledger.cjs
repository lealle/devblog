// PR 피드백 원장 (pr-feedback-standard v2)
// - PR 본문·대화 댓글·리뷰·리뷰 스레드 댓글에서 FB-ID 기록을 모아 표로 보여 준다.
// - 사용자 원문 댓글에 출처 표기가 없으면 실패(status=failure)로 알린다.
// - 사용자 발언을 요약·수정·재작성하지 않는다. FB-ID·링크·상태 표기만 다룬다.
// - 자동 댓글은 PR 병합/종료 때 새 댓글 1개만 추가한다(기존 댓글 수정·삭제 없음).
'use strict';

const LEDGER_VERSION = 'v2';
const FINAL_MARKER = '<!-- pr-feedback-ledger:final -->';
const STATUS_CONTEXT = 'pr-feedback-ledger';
const FB_ID = /\bFB-(\d{3,})\b/g;
const DECISIONS = ['반영 완료', '부분 반영', '보류', '기각', '추가 검토 필요', '접수', '미해결', '일부 반영', '적용'];

const KIND_RULES = [
  ['original', /원문/],
  ['plan', /분석|계획|검토|해석|판단 및/],
  ['result', /결과|수정 및|수정 결과/],
  ['verify', /검증/],
  ['final', /최종|결정|종료|병합 진행/],
];

function idsIn(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(FB_ID)) out.add(`FB-${m[1]}`);
  return [...out];
}

function headingLines(body) {
  return String(body || '')
    .split(/\r?\n/)
    .filter((l) => /^\s{0,3}#{1,6}\s/.test(l) || /^\s*\*\*[^*]*FB-\d{3,}[^*]*\*\*\s*$/.test(l));
}

function kindsOf(text) {
  const kinds = new Set();
  for (const [kind, re] of KIND_RULES) if (re.test(text)) kinds.add(kind);
  return kinds;
}

function hasProvenance(body) {
  const b = String(body || '');
  return /출처\s*[:：]/.test(b) || /(AI|사용자)\s*(대리|직접)\s*기록/.test(b);
}

function hasQuote(body) {
  return String(body || '').split(/\r?\n/).some((l) => /^\s*>\s*\S/.test(l));
}

function lastStatus(body) {
  let found = null;
  for (const line of String(body || '').split(/\r?\n/)) {
    const m = line.match(/^\s*[-*]?\s*(?:\*\*)?(?:상태|결정|최종 판단|최종 결정)(?:\*\*)?\s*[:：]\s*(.+?)\s*$/);
    if (m) found = m[1].replace(/\*\*/g, '').trim();
  }
  if (!found) return null;
  const hit = DECISIONS.find((d) => found.includes(d));
  return hit ? hit : found.slice(0, 40);
}

// items: [{kind:'body'|'comment'|'review'|'review_comment', body, url, created_at, author}]
function buildLedger(items) {
  const sorted = [...items].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  const entries = new Map();
  const errors = [];
  const warnings = [];
  const entry = (id) => {
    if (!entries.has(id)) entries.set(id, { id, original: [], plan: [], result: [], verify: [], final: [], mentions: [], status: null, statusUrl: null });
    return entries.get(id);
  };

  for (const item of sorted) {
    if (item.kind === 'body') continue; // 본문은 요약이므로 기록 원장에서 제외(언급만 확인)
    if (String(item.body || '').includes(FINAL_MARKER)) continue; // 자동 스냅샷 자신은 제외
    const heads = headingLines(item.body);
    const headed = new Set();
    for (const h of heads) {
      const ids = idsIn(h);
      const kinds = kindsOf(h);
      for (const id of ids) {
        headed.add(id);
        const e = entry(id);
        if (kinds.size === 0) e.mentions.push(item.url);
        for (const k of kinds) e[k].push(item.url);
        if (kinds.has('original')) {
          if (!hasProvenance(item.body)) {
            errors.push(`${id}: 원문 댓글에 출처 표기가 없습니다 (\`출처: 사용자 채팅 원문 / 기록자: AI 대리 기록\`) — ${item.url}`);
          }
          if (!hasQuote(item.body)) {
            warnings.push(`${id}: 원문 댓글에 인용(\`>\`)된 사용자 문장이 없습니다 — ${item.url}`);
          }
        }
      }
    }
    for (const id of idsIn(item.body)) {
      if (!headed.has(id)) entry(id).mentions.push(item.url);
    }
    const st = lastStatus(item.body);
    if (st) {
      const target = heads.flatMap((h) => idsIn(h));
      const ids = target.length ? target : idsIn(item.body);
      for (const id of ids) {
        const e = entry(id);
        e.status = st;
        e.statusUrl = item.url;
      }
    }
  }

  for (const e of entries.values()) {
    const recorded = e.original.length + e.plan.length + e.result.length + e.verify.length + e.final.length;
    if (recorded === 0) continue; // 단순 언급만 있는 ID는 경고하지 않음(다른 PR의 FB 참조 등)
    if (e.original.length === 0) warnings.push(`${e.id}: 원문 댓글(\`[${e.id}] 사용자 피드백 · 원문\`)이 이 PR에 없습니다. 다른 곳에 있다면 링크를 남기세요.`);
    if (e.result.length + e.verify.length > 0 && e.plan.length === 0) warnings.push(`${e.id}: 분석·수정 계획 댓글 없이 결과만 있습니다.`);
  }
  return { entries: [...entries.values()].sort((a, b) => a.id.localeCompare(b.id)), errors, warnings };
}

function link(urls) {
  if (!urls || urls.length === 0) return '—';
  return urls.map((u, i) => `[${i + 1}](${u})`).join(' ');
}

function renderTable(ledger) {
  const rows = ledger.entries.filter((e) => e.original.length + e.plan.length + e.result.length + e.verify.length + e.final.length > 0);
  if (rows.length === 0) return '_이 PR에는 FB-ID로 기록된 피드백이 없습니다._';
  const lines = ['| FB-ID | 원문 | 분석·계획 | 수정 결과 | 검증 | 최종 결정 | 마지막 상태 표기 |', '| --- | --- | --- | --- | --- | --- | --- |'];
  for (const e of rows) {
    lines.push(`| ${e.id} | ${link(e.original)} | ${link(e.plan)} | ${link(e.result)} | ${link(e.verify)} | ${link(e.final)} | ${e.status ? `${e.status}` : '—'} |`);
  }
  return lines.join('\n');
}

function renderSummary(ledger, extra = {}) {
  const out = [`## PR 피드백 원장 (${LEDGER_VERSION})`, '', renderTable(ledger), ''];
  if (typeof extra.unresolvedThreads === 'number') out.push(`- 미해결 리뷰 스레드: **${extra.unresolvedThreads}**`);
  if (ledger.errors.length) out.push('', '### 오류 (수정 필요)', ...ledger.errors.map((e) => `- ${e}`));
  if (ledger.warnings.length) out.push('', '### 확인 필요', ...ledger.warnings.map((w) => `- ${w}`));
  out.push('', '_이 원장은 FB-ID·링크·상태 표기만 모읍니다. 사용자 원문을 바꾸거나 요약하지 않습니다._');
  return out.join('\n');
}

function renderFinal(ledger, pr, extra = {}) {
  const how = pr.merged ? `병합됨 (${pr.merge_commit_sha ? pr.merge_commit_sha.slice(0, 7) : 'SHA 미확인'})` : '병합 없이 종료됨';
  const out = [
    FINAL_MARKER,
    '### PR 피드백 원장 스냅샷 (자동 기록)',
    '',
    `- PR 처리: ${how}`,
    typeof extra.unresolvedThreads === 'number' ? `- 종료 시점 미해결 리뷰 스레드: ${extra.unresolvedThreads}` : null,
    '',
    renderTable(ledger),
    '',
  ].filter((l) => l !== null);
  const open = ledger.entries.filter((e) => e.original.length && !['반영 완료', '기각'].includes(e.status));
  if (open.length) out.push(`- 최종 결정이 '반영 완료/기각'이 아닌 FB: ${open.map((e) => `${e.id}(${e.status || '상태 표기 없음'})`).join(', ')} — 후속 Issue 여부를 확인하세요.`);
  if (ledger.errors.length) out.push(...ledger.errors.map((e) => `- 오류: ${e}`));
  out.push('', '출처: GitHub Actions `pr-feedback-ledger` 자동 기록. FB별 결정 **이유**는 작업자/AI가 직접 남긴 댓글을 따릅니다. 병합은 사용자 승인·출시·정본 확정을 뜻하지 않습니다.');
  return out.join('\n');
}

async function collect(github, owner, repo, number) {
  const pr = (await github.rest.pulls.get({ owner, repo, pull_number: number })).data;
  const items = [{ kind: 'body', body: pr.body || '', url: pr.html_url, created_at: pr.created_at, author: pr.user && pr.user.login }];
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: number, per_page: 100 });
  for (const c of comments) items.push({ kind: 'comment', body: c.body, url: c.html_url, created_at: c.created_at, author: c.user && c.user.login });
  const reviews = await github.paginate(github.rest.pulls.listReviews, { owner, repo, pull_number: number, per_page: 100 });
  for (const r of reviews) if (r.body) items.push({ kind: 'review', body: r.body, url: r.html_url, created_at: r.submitted_at, author: r.user && r.user.login });
  const rcs = await github.paginate(github.rest.pulls.listReviewComments, { owner, repo, pull_number: number, per_page: 100 });
  for (const c of rcs) items.push({ kind: 'review_comment', body: c.body, url: c.html_url, created_at: c.created_at, author: c.user && c.user.login });
  let unresolvedThreads;
  try {
    const q = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){nodes{isResolved}}}}}`;
    const res = await github.graphql(q, { o: owner, r: repo, n: number });
    unresolvedThreads = res.repository.pullRequest.reviewThreads.nodes.filter((t) => !t.isResolved).length;
  } catch (e) {
    unresolvedThreads = undefined;
  }
  return { pr, items, comments, unresolvedThreads };
}

async function run({ github, context, core }) {
  const { owner, repo } = context.repo;
  const number = context.payload.pull_request ? context.payload.pull_request.number : context.payload.issue && context.payload.issue.number;
  if (!number) return;
  const { pr, items, comments, unresolvedThreads } = await collect(github, owner, repo, number);
  const ledger = buildLedger(items);
  const summary = renderSummary(ledger, { unresolvedThreads });
  await core.summary.addRaw(summary).write();

  const failed = ledger.errors.length > 0;
  const desc = failed
    ? `출처 표기 누락 ${ledger.errors.length}건`
    : `FB ${ledger.entries.filter((e) => e.original.length).length}건 · 확인 필요 ${ledger.warnings.length}건 · 미해결 스레드 ${unresolvedThreads ?? '?'}`;
  try {
    await github.rest.repos.createCommitStatus({
      owner, repo, sha: pr.head.sha, state: failed ? 'failure' : 'success', context: STATUS_CONTEXT,
      description: desc.slice(0, 140),
      target_url: `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`,
    });
  } catch (e) {
    core.warning(`커밋 상태 기록 실패: ${e.message}`);
  }

  const closing = context.eventName === 'pull_request' && context.payload.action === 'closed';
  if (closing) {
    const already = comments.some((c) => String(c.body || '').includes(FINAL_MARKER));
    const hasRecords = ledger.entries.some((e) => e.original.length + e.plan.length + e.result.length + e.verify.length + e.final.length > 0);
    if (!already && hasRecords) {
      await github.rest.issues.createComment({ owner, repo, issue_number: number, body: renderFinal(ledger, pr, { unresolvedThreads }) });
    }
  }
  if (failed) core.setFailed(ledger.errors.join('\n'));
}

module.exports = { run, buildLedger, renderSummary, renderFinal, lastStatus, hasProvenance, idsIn, FINAL_MARKER, LEDGER_VERSION };

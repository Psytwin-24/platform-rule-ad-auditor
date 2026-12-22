// Browser wiring for the demo. Every value on screen is recomputed from
// logic.js: no state is cached between runs and nothing leaves the tab.

import {
  SAMPLE_POLICY_PACK,
  parsePolicyPack,
  retrieve,
  buildPrompt,
  parseVerdicts,
  audit,
  hookScore,
  matchRule,
} from './logic.js';

const $ = (id) => document.getElementById(id);

const els = {
  creative: $('creative'),
  landing: $('landing'),
  pack: $('pack'),
  run: $('run'),
  meta: $('meta'),
  score: $('score'),
  decision: $('decision'),
  creativeView: $('creativeView'),
  landingView: $('landingView'),
  hookGrid: $('hookGrid'),
  hookNotes: $('hookNotes'),
  packErrors: $('packErrors'),
  findings: $('findings'),
  findingsHint: $('findingsHint'),
  modelReply: $('modelReply'),
  sampleReply: $('sampleReply'),
  verdictMeta: $('verdictMeta'),
  verdictList: $('verdictList'),
  dropped: $('dropped'),
  prompt: $('prompt'),
  promptMeta: $('promptMeta'),
  copyPrompt: $('copyPrompt'),
};

const escapeHtml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Paint one source text with <mark> around each span. Spans from different
// rules can overlap, so every boundary is a cut point: marks that end there
// close, marks that start there open. The original characters are escaped;
// the text is never rebuilt from the spans.
function highlight(text, spans) {
  const body = String(text ?? '');
  if (!body) return '<span class="empty">empty</span>';
  const seen = new Set();
  const marks = [];
  for (const s of spans) {
    const start = Math.max(0, s.start);
    const end = Math.min(body.length, s.end);
    if (end <= start) continue;
    const key = `${start}:${end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    marks.push({ start, end });
  }
  if (!marks.length) return escapeHtml(body);

  const points = [...new Set([0, body.length, ...marks.flatMap((m) => [m.start, m.end])])].sort((a, b) => a - b);
  const open = new Set();
  let html = '';
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    for (const m of marks) {
      if (m.end === point && open.has(m)) {
        html += '</mark>';
        open.delete(m);
      }
    }
    for (const m of marks) {
      if (m.start === point && !open.has(m)) {
        html += '<mark>';
        open.add(m);
      }
    }
    const next = points[i + 1];
    if (next !== undefined && next > point) html += escapeHtml(body.slice(point, next));
  }
  return html;
}

function spansFor(rules, text) {
  const out = [];
  for (const rule of rules) {
    for (const span of matchRule(rule, text)) {
      out.push({ ...span, ruleId: rule.id });
    }
  }
  return out;
}

function severityChip(severity) {
  const label = severity === 'block' ? 'block' : severity === 'warn' ? 'warn' : 'none';
  return `<span class="chip ${label}">${escapeHtml(label)}</span>`;
}

function verdictChip(verdict) {
  if (!verdict) return '<span class="hint">no verdict</span>';
  return `<span class="chip verdict-${escapeHtml(verdict)}">${escapeHtml(verdict)}</span>`;
}

function evidenceCell(finding) {
  const parts = [];
  const matchedText = new Set();
  for (const ev of finding.evidence) {
    matchedText.add(ev.text.toLowerCase());
    parts.push(`<span class="ev" data-src="${escapeHtml(ev.source)}">${escapeHtml(ev.text)}</span>`);
  }
  // The model's quote is shown only when it adds something the matcher did not
  // already find, and it is marked as verified or unverified against the copy.
  if (finding.verdict && finding.evidenceQuoted && !matchedText.has(finding.evidenceQuoted.toLowerCase())) {
    const tag = finding.evidenceGrounded === true ? 'quote verified' : finding.evidenceGrounded === false ? 'quote not in copy' : 'quote';
    parts.push(`<span class="ev" data-src="${escapeHtml(tag)}">${escapeHtml(finding.evidenceQuoted)}</span>`);
  }
  if (!parts.length) return finding.verdict ? '<span class="hint">no match in the copy</span>' : '<span class="hint">none</span>';
  return parts.join('');
}

function sampleReplyText(allowed) {
  const pick = (id) => allowed.includes(id);
  const verdicts = [];
  if (pick('SRCH-01')) {
    verdicts.push({ rule_id: 'SRCH-01', verdict: 'fail', evidence: 'guaranteed results', rewrite: 'Results depend on your plan and how often you train' });
  }
  if (pick('SOC-02')) {
    verdicts.push({ rule_id: 'SOC-02', verdict: 'needs-fix', evidence: 'Are you overweight?', rewrite: 'Want a plan that fits your week?' });
  }
  if (pick('LP-01')) {
    verdicts.push({ rule_id: 'LP-01', verdict: 'fix', evidence: 'fees apply', rewrite: 'Plans are 29 a month. Delivery is added at checkout.' });
  }
  verdicts.push({ rule_id: 'LP-99', verdict: 'fail', evidence: 'invented rule', rewrite: '' });
  return '```json\n' + JSON.stringify({ verdicts }, null, 2) + '\n```';
}

function run() {
  const creative = els.creative.value;
  const landingPage = els.landing.value;
  const { rules, errors } = parsePolicyPack(els.pack.value);
  const allowed = rules.map((r) => r.id);
  const parsed = parseVerdicts(els.modelReply.value, allowed);
  const result = audit({ creative, landingPage, rules, verdicts: parsed.verdicts });

  // Header
  els.score.textContent = String(result.score);
  els.decision.textContent = result.decision;
  els.decision.className = `badge ${result.decision}`;
  els.meta.textContent = `${rules.length} rules parsed, ${errors.length} pack errors`;

  // Pack errors
  if (errors.length) {
    els.packErrors.innerHTML = `<div class="errors"><strong>${errors.length} pack ${errors.length === 1 ? 'error' : 'errors'}</strong><ul>${errors
      .map((e) => `<li>${escapeHtml(e)}</li>`)
      .join('')}</ul></div>`;
  } else {
    els.packErrors.innerHTML = '';
  }

  // Highlighted sources. Only rules in the loaded pack are considered.
  els.creativeView.innerHTML = highlight(creative, spansFor(rules, creative));
  els.landingView.innerHTML = highlight(landingPage, spansFor(rules, landingPage));

  // Hook diagnostics: run on the first line that has words.
  const hookLine = creative.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
  const hook = hookScore(hookLine);
  els.hookGrid.innerHTML = [
    ['words', hook.wordCount],
    ['number', hook.hasNumber ? 'yes' : 'no'],
    ['question', hook.isQuestion ? 'yes' : 'no'],
    ['speaks to you', hook.hasYou ? 'yes' : 'no'],
  ]
    .map(([k, v]) => `<div class="hook-cell"><span class="k">${escapeHtml(k)}</span><span class="v">${escapeHtml(v)}</span></div>`)
    .join('');
  els.hookNotes.innerHTML = hook.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('');

  // Findings table
  if (!result.findings.length) {
    els.findings.innerHTML = '<tr><td colspan="4"><span class="empty">No rule matched this copy and no verdicts were accepted.</span></td></tr>';
  } else {
    els.findings.innerHTML = result.findings
      .map((f) => {
        const title = f.title ? `<span class="title">${escapeHtml(f.title)}</span>` : '';
        return `<tr>
          <td class="rule"><span class="id">${escapeHtml(f.ruleId)}</span>${title}</td>
          <td>${severityChip(f.severity)}</td>
          <td>${verdictChip(f.verdict)}</td>
          <td>${evidenceCell(f)}</td>
        </tr>`;
      })
      .join('');
  }
  els.findingsHint.textContent = `Score starts at 100, minus 35 per block finding and 15 per warn. Decision is block when a block rule fails or shows two separate phrases, fix when anything else matched.${parsed.hallucinated ? ` ${parsed.hallucinated} verdict${parsed.hallucinated === 1 ? '' : 's'} cited an unknown rule id and ${parsed.hallucinated === 1 ? 'was' : 'were'} dropped.` : ''}`;

  // Validated verdicts
  if (!parsed.parsed) {
    els.verdictMeta.textContent = parsed.error ?? 'nothing to validate';
    els.verdictList.innerHTML = '';
    els.dropped.innerHTML = '';
  } else {
    els.verdictMeta.textContent = `${parsed.verdicts.length} accepted, ${parsed.hallucinated} dropped`;
    els.verdictList.innerHTML = parsed.verdicts
      .map((v) => `<li>
        <span class="rid">${escapeHtml(v.rule_id)}</span>
        <span class="chip verdict-${escapeHtml(v.verdict)}">${escapeHtml(v.verdict)}</span>
        ${v.evidence ? `<span class="hint">evidence: ${escapeHtml(v.evidence)}</span>` : '<span class="hint">no evidence quoted</span>'}
        ${v.rewrite ? `<span class="rewrite">rewrite: ${escapeHtml(v.rewrite)}</span>` : ''}
      </li>`)
      .join('');
    els.dropped.innerHTML = parsed.hallucinated
      ? `<b>${parsed.hallucinated}</b> verdict${parsed.hallucinated === 1 ? '' : 's'} dropped because the rule id is not in this pack.`
      : '';
  }

  // Prompt for the top rules that match this copy, capped at 4. Rules with no
  // match are left out: a real run would not spend tokens on them.
  const combined = `${creative}\n${landingPage}`;
  const top = retrieve(combined, rules, 4).filter((t) => t.score > 0);
  const prompt = buildPrompt({ creative, landingPage, rules: top.map((t) => t.rule) });
  els.prompt.textContent = prompt;
  els.promptMeta.textContent = top.length
    ? `Top ${top.length} of ${rules.length} rules: ${top.map((t) => `${t.id} (${t.score})`).join(', ')}`
    : 'Nothing matched, so the prompt carries no rules';

  return { result, parsed, top, prompt, allowed };
}

els.run.addEventListener('click', run);
for (const el of [els.creative, els.landing, els.pack, els.modelReply]) {
  el.addEventListener('input', run);
}
els.sampleReply.addEventListener('click', () => {
  const { allowed } = { allowed: parsePolicyPack(els.pack.value).rules.map((r) => r.id) };
  els.modelReply.value = sampleReplyText(allowed);
  run();
});
els.copyPrompt.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(els.prompt.textContent);
    els.copyPrompt.textContent = 'Copied';
    setTimeout(() => (els.copyPrompt.textContent = 'Copy prompt'), 1400);
  } catch {
    els.copyPrompt.textContent = 'Copy failed';
    setTimeout(() => (els.copyPrompt.textContent = 'Copy prompt'), 1400);
  }
});

els.pack.value = SAMPLE_POLICY_PACK;
run();

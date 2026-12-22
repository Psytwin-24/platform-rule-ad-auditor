// Platform-Rule Ad and Content Auditor
// Deterministic core: parse policy docs, pull the rules that matter for one
// creative, bound the prompt to citations, then check what the model returned.
// No dependencies, no network. Everything here runs the same in Node and a browser.

export const SEVERITY_WEIGHT = { block: 35, warn: 15 };
export const SEVERITIES = ['block', 'warn'];
export const VERDICTS = ['pass', 'fail', 'fix'];
export const STRONG_MATCH_TRIGGERS = 2;

// Illustrative rules written for this demo. They are not copied from any
// platform and they are not legal advice. Replace them with a pack built from
// the policy pages you actually have to follow.
export const SAMPLE_POLICY_PACK = `# Illustrative policy pack (written for this demo, not copied from a platform)
# Each rule has an id, a severity (block or warn), and trigger phrases.

### [SRCH-01] Absolute performance claims (block)
platform: search ads
source: illustrative pack, search ad claims
triggers: guaranteed results, guaranteed, risk free, 100 percent
Guaranteed outcomes in copy promise something the landing page cannot prove.
The rule applies when the claim is about results the seller controls only partly.

### [SRCH-02] Superlatives without a source (warn)
platform: search ads
source: illustrative pack, substantiation
triggers: best in the world, number one, the best, #1
A superlative needs a named, dated source or a clear basis for the comparison.

### [SRCH-03] Urgency framing (warn)
platform: search ads
source: illustrative pack, pressure tactics
triggers: act now, last chance, only today, hurry
Countdown pressure is allowed when the deadline is real and stated plainly.

### [SOC-01] Before and after body claims (block)
platform: social ads
source: illustrative pack, social creative review
triggers: before and after, lose weight fast, two sizes in a week
Visual or written transformation claims need evidence and often a disclaimer.

### [SOC-02] Personal attributes in the hook (warn)
platform: social ads
source: illustrative pack, social creative review
triggers: are you overweight, your debt, your credit score
Calling out a personal trait can feel invasive. Prefer describing the problem.

### [SOC-03] Invented social proof (block)
platform: social ads
source: illustrative pack, social proof
triggers: as seen on tv, doctors recommend, trusted by millions
A proof claim needs a checkable source. Invented endorsement is a hard stop.

### [LP-01] Hidden costs (block)
platform: landing pages
source: illustrative pack, landing page quality
triggers: fees apply, plus shipping, additional charges, terms apply
The price shown in the ad must be reachable on the landing page without a trap.

### [LP-02] Thin page with no way to make contact (warn)
platform: landing pages
source: illustrative pack, landing page quality
triggers: coming soon, under construction, contact us later
A page that collects a click but offers no details and no contact path is thin.
`;

/**
 * mulberry32 seeded generator. Same seed, same sequence, every run.
 */
export function makeRng(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HEADING = /^###\s*\[([^\]]+)\]\s*(.*)$/;
// Field lines are short keys. A sentence such as "Note: this is prose" keeps
// its colon and stays in the rule text.
const FIELD = /^([a-zA-Z][a-zA-Z0-9 _-]{0,24}):\s*(.*)$/;

/**
 * Parse a policy pack.
 *
 * Rule heading: '### [ID] Title (severity)'. Severity is block or warn.
 * Body lines: 'platform: ...', 'source: ...', 'triggers: a, b', plus prose.
 * Everything under a heading belongs to that rule until the next heading.
 */
export function parsePolicyPack(text) {
  const rules = [];
  const errors = [];
  const seen = new Map();
  const lines = String(text ?? '').split(/\r?\n/);

  let current = null;

  const close = () => {
    if (!current) return;
    if (!current.severity) {
      errors.push(`Rule ${current.id} has no severity in its heading`);
    }
    if (!current.triggers.length) {
      errors.push(`Rule ${current.id} has no triggers line`);
    }
    if (!current._duplicate) {
      delete current._duplicate;
      rules.push(current);
    }
    current = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const m = HEADING.exec(line);
      if (!m) {
        if (line.startsWith('###')) {
          errors.push(`Line ${i + 1}: bad rule heading, expected "### [ID] Title (severity)"`);
        }
        continue; // plain comment or pack title
      }
      close();
      const id = m[1].trim();
      const rest = m[2].trim();
      const tail = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(rest);
      const title = (tail ? tail[1] : rest).trim();
      const severityRaw = (tail ? tail[2] : '').trim().toLowerCase();
      const duplicate = seen.has(id);
      if (duplicate) {
        errors.push(`Line ${i + 1}: duplicate rule id ${id} (first seen on line ${seen.get(id)})`);
      } else {
        seen.set(id, i + 1);
      }
      current = {
        id,
        platform: 'unspecified',
        title,
        text: '',
        severity: SEVERITIES.includes(severityRaw) ? severityRaw : '',
        triggers: [],
        source: '',
        _duplicate: duplicate,
      };
      if (severityRaw && !SEVERITIES.includes(severityRaw)) {
        errors.push(`Line ${i + 1}: rule ${id} has unknown severity "${severityRaw}"`);
      }
      continue;
    }
    if (!current) {
      // Prose before the first rule (for example a one line summary) is ignored.
      continue;
    }
    const field = FIELD.exec(line);
    if (field) {
      const key = field[1].trim().toLowerCase();
      const value = field[2].trim();
      if (key === 'platform') current.platform = value || 'unspecified';
      else if (key === 'source') current.source = value;
      else if (key === 'triggers') {
        current.triggers = value
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);
      } else {
        current.text = current.text ? `${current.text}\n${line}` : line;
      }
      continue;
    }
    current.text = current.text ? `${current.text}\n${line}` : line;
  }
  close();

  return { rules, errors };
}

/**
 * Lowercase word tokens: letters and digits, with apostrophes and hyphens kept
 * inside a token so "don't" and "risk-free" survive.
 */
export function tokenize(text) {
  return (String(text ?? '').toLowerCase().match(/[a-z0-9]+(?:['\u2019-][a-z0-9]+)*/g) ?? []);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function phraseRe(phrase) {
  // Whole phrase, insensitive to case. A run of spaces or hyphens inside the
  // phrase matches a run of spaces or hyphens, so "risk free" finds "risk-free".
  const parts = phrase.trim().split(/[\s-]+/).map(escapeRe);
  return new RegExp(`(?<![a-z0-9])${parts.join('[\\s-]+')}(?![a-z0-9])`, 'gi');
}

/**
 * Find trigger phrases in text. Every span is an exact slice of the original:
 * text.slice(start, end) returns the phrase as it was written, casing included.
 */
export function matchRule(rule, text) {
  const haystack = String(text ?? '');
  if (!haystack || !rule || !Array.isArray(rule.triggers)) return [];
  const spans = [];
  for (const trigger of rule.triggers) {
    const phrase = String(trigger ?? '').trim();
    if (!phrase) continue;
    const re = phraseRe(phrase);
    let m;
    while ((m = re.exec(haystack)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      spans.push({ trigger: phrase, start: m.index, end: m.index + m[0].length });
      if (m[0].length < 2) re.lastIndex += 1;
    }
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  // A short trigger inside a longer match of the same rule is the same phrase
  // seen twice: "guaranteed" inside "guaranteed results". Keep the longest.
  return spans.filter((span) => {
    return !spans.some(
      (other) =>
        other !== span &&
        other.start <= span.start &&
        other.end >= span.end &&
        other.end - other.start > span.end - span.start,
    );
  });
}

/**
 * Distinct triggers that do not overlap each other. "guaranteed results" and
 * "guaranteed" on the same words count once, so a strong match means two
 * separate phrases in the copy, not one phrase listed twice.
 */
function distinctTriggers(evidence) {
  const byLength = [...evidence].sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const kept = [];
  const names = new Set();
  for (const span of byLength) {
    if (kept.some((k) => span.start < k.end && k.start < span.end)) continue;
    kept.push(span);
    names.add(span.trigger);
  }
  return names.size;
}
const coverage = (evidence, text) => {
  const total = String(text ?? '').length || 1;
  const covered = evidence.reduce((sum, e) => sum + (e.end - e.start), 0);
  return covered / total;
};

/**
 * Rank rules for a piece of text. More distinct triggers wins, then the share
 * of the text that the triggers cover. Ties fall back to pack order, and the
 * input array is never mutated.
 */
export function retrieve(text, rules, k = 3) {
  const body = String(text ?? '');
  const limit = Math.max(0, Math.min(Number.isFinite(k) ? Math.trunc(k) : 3, (rules ?? []).length));
  const scored = (rules ?? []).map((rule, order) => {
    const evidence = matchRule(rule, body);
    return {
      rule,
      id: rule.id,
      score: distinctTriggers(evidence),
      coverage: coverage(evidence, body),
      evidence,
      order,
    };
  });
  scored.sort((a, b) => b.score - a.score || b.coverage - a.coverage || a.order - b.order);
  return scored.slice(0, limit).map(({ rule, score, coverage: cov, evidence }) => ({
    id: rule.id,
    rule,
    score,
    coverage: cov,
    evidence,
  }));
}

/** Readable rule body used in prompts: heading facts first, then prose. */
function ruleToLines(rule, i) {
  const triggers = Array.isArray(rule.triggers) ? rule.triggers.join(', ') : '';
  const lines = [
    `Rule ${i + 1}: ${rule.id}`,
    `Title: ${rule.title}`,
    `Platform: ${rule.platform || 'unspecified'}`,
    `Severity: ${rule.severity || 'unspecified'}`,
    `Required triggers: ${triggers || 'none listed'}`,
    `Source: ${rule.source || 'not stated'}`,
    'Rule text:',
    rule.text || '(no body text)',
  ];
  return lines.join('\n');
}

/**
 * Build the prompt that goes to the model. The full text of every supplied
 * rule appears in it; no rule outside the supplied set can be cited because
 * only supplied ids are printed in the allowed list.
 *
 * Returns a string with one extra property, allowedIds, so the caller can hand
 * the same list to parseVerdicts without rebuilding it from the rules array:
 *
 *   const prompt = buildPrompt({ creative, landingPage, rules });
 *   const { verdicts } = parseVerdicts(reply, prompt.allowedIds);
 */
export function buildPrompt({ creative = '', landingPage = '', rules = [] } = {}) {
  const allowedIds = rules.map((r) => r.id);
  const blocks = rules.map((rule, i) => ruleToLines(rule, i)).join('\n\n');
  const lines = [
    'You are auditing a paid ad and the page it points at against the policy rules below.',
    'Return only findings you can tie to a quoted substring of the creative or the landing page.',
    '',
    'CREATIVE',
    '--------',
    creative.trim() || '(empty)',
    '',
    'LANDING PAGE',
    '------------',
    landingPage.trim() || '(empty)',
    '',
    'POLICY RULES',
    '------------',
    blocks || '(no rules supplied)',
    '',
    'ALLOWED RULE IDS',
    '----------------',
    allowedIds.length ? allowedIds.join(', ') : '(none)',
    '',
    'OUTPUT RULES',
    '1. Reply with a single JSON object inside a fenced block. No other prose.',
    '2. The object has one key, "verdicts", an array with at most one entry per rule id above.',
    '3. Each entry has exactly these keys:',
    '   - rule_id: one of the allowed rule ids. Only the supplied rule ids may be cited.',
    '   - verdict: "pass", "fail" or "fix". Use pass only when the rule was checked and holds.',
    '   - evidence: an exact quoted substring copied from the creative or the landing page.',
    '   - rewrite: a replacement for the flagged line, or "" when nothing needs changing.',
    '4. If no rule is triggered, return {"verdicts": []}.',
    '5. Do not invent rule ids, do not cite rules that are not in the allowed list, and',
    '   do not paraphrase the evidence. I will check every evidence string against the source.',
  ];
  const prompt = new String(lines.join('\n'));
  prompt.allowedIds = allowedIds;
  return prompt;
}

const VERDICT_ALIASES = new Map([
  ['pass', 'pass'],
  ['passed', 'pass'],
  ['ok', 'pass'],
  ['clear', 'pass'],
  ['allow', 'pass'],
  ['allowed', 'pass'],
  ['compliant', 'pass'],
  ['no issue', 'pass'],
  ['fail', 'fail'],
  ['failed', 'fail'],
  ['block', 'fail'],
  ['blocked', 'fail'],
  ['reject', 'fail'],
  ['rejected', 'fail'],
  ['violation', 'fail'],
  ['breach', 'fail'],
  ['fix', 'fix'],
  ['needs fix', 'fix'],
  ['needs-fix', 'fix'],
  ['revise', 'fix'],
  ['revision', 'fix'],
  ['rewrite', 'fix'],
  ['edit', 'fix'],
  ['warn', 'fix'],
  ['warning', 'fix'],
  ['caution', 'fix'],
]);

export function normalizeVerdict(value) {
  const key = String(value ?? '').trim().toLowerCase().replace(/[\s_]+/g, ' ').replace(/-/g, ' ');
  return VERDICT_ALIASES.get(key) ?? VERDICT_ALIASES.get(key.replace(/ /g, '')) ?? 'fix';
}

function extractJsonCandidates(raw) {
  const candidates = [];
  const fenced = /```(?:json|JSON|javascript|js)?\s*([\s\S]*?)```/g;
  let f;
  while ((f = fenced.exec(raw)) !== null) candidates.push(f[1].trim());
  candidates.push(raw.trim());
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(raw.slice(first, last + 1));
  const lastFirst = raw.lastIndexOf('{');
  if (lastFirst !== -1 && last > lastFirst) candidates.push(raw.slice(lastFirst, last + 1));
  return candidates;
}

function verdictListFrom(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || typeof parsed !== 'object') return null;
  if (Array.isArray(parsed.verdicts)) return parsed.verdicts;
  if (Array.isArray(parsed.results)) return parsed.results;
  if (Array.isArray(parsed.findings)) return parsed.findings;
  if (typeof parsed.rule_id === 'string') return [parsed];
  return null;
}

/**
 * Read a model reply. Tolerates a fenced block, leading prose, and a bare
 * object. Verdicts citing an id outside allowedIds are dropped and counted.
 */
export function parseVerdicts(modelText, allowedIds = []) {
  const raw = String(modelText ?? '');
  const allowed = new Set(allowedIds);
  const verdicts = [];
  let hallucinated = 0;

  if (!raw.trim()) {
    return { verdicts, hallucinated, parsed: false, error: 'empty model response' };
  }

  let list = null;
  let sawJson = false;
  for (const candidate of extractJsonCandidates(raw)) {
    try {
      const parsed = JSON.parse(candidate);
      sawJson = true;
      list = verdictListFrom(parsed);
      if (list) break;
    } catch {
      // try the next candidate
    }
  }

  if (!list) {
    return {
      verdicts,
      hallucinated,
      parsed: false,
      error: sawJson ? 'JSON had no verdicts array' : 'no JSON object found in the response',
    };
  }

  const seenIds = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.rule_id ?? item.ruleId ?? item.id ?? '').trim();
    if (!allowed.has(id)) {
      hallucinated += 1;
      continue;
    }
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    verdicts.push({
      rule_id: id,
      verdict: normalizeVerdict(item.verdict),
      evidence: String(item.evidence ?? '').trim(),
      rewrite: String(item.rewrite ?? '').trim(),
    });
  }

  return { verdicts, hallucinated, parsed: true };
}

function dedupeSpans(evidence) {
  const seen = new Set();
  return [...evidence]
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .filter((e) => {
      const key = `${e.start}:${e.end}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** True when a quote of 8 characters or more appears inside at least one source. */
function evidenceIsGrounded(evidence, sources) {
  const quote = String(evidence ?? '').trim();
  if (quote.length < 8) return null;
  const lower = sources.map((s) => String(s).toLowerCase());
  return lower.some((s) => s.includes(quote.toLowerCase()));
}

/**
 * Turn verdicts and lexical matches into one decision.
 *
 * Score starts at 100 and drops 35 per block finding and 15 per warn finding,
 * floored at 0. Decision is block when a block rule fails or a block rule has
 * 2 or more distinct trigger phrases in the copy, fix when anything else is
 * matched or flagged, clear when nothing is.
 */
export function audit({ creative = '', landingPage = '', rules = [], verdicts = [] } = {}) {
  const sources = [creative, landingPage];
  const analysis = new Map();

  for (const rule of rules) {
    const evidence = [
      ...matchRule(rule, creative).map((e) => ({ ...e, text: creative.slice(e.start, e.end), source: 'creative' })),
      ...matchRule(rule, landingPage).map((e) => ({ ...e, text: landingPage.slice(e.start, e.end), source: 'landing' })),
    ];
    analysis.set(rule.id, {
      evidence: dedupeSpans(evidence),
      distinctTriggers: distinctTriggers(evidence),
    });
  }

  const findings = [];
  const used = new Set();

  for (const v of verdicts ?? []) {
    const rule = (rules ?? []).find((r) => r.id === v.rule_id);
    if (!rule || used.has(rule.id)) continue;
    used.add(rule.id);
    const info = analysis.get(rule.id) ?? { evidence: [], distinctTriggers: 0 };
    findings.push({
      ruleId: rule.id,
      title: rule.title,
      severity: rule.severity,
      verdict: normalizeVerdict(v.verdict),
      evidence: info.evidence,
      distinctTriggers: info.distinctTriggers,
      evidenceQuoted: v.evidence ?? '',
      evidenceGrounded: evidenceIsGrounded(v.evidence ?? '', sources),
      rewrite: v.rewrite ?? '',
      matched: info.evidence.length > 0,
      source: 'model',
    });
  }

  for (const rule of rules ?? []) {
    if (used.has(rule.id)) continue;
    const info = analysis.get(rule.id);
    if (!info.evidence.length) continue;
    findings.push({
      ruleId: rule.id,
      title: rule.title,
      severity: rule.severity,
      verdict: null,
      evidence: info.evidence,
      distinctTriggers: info.distinctTriggers,
      evidenceQuoted: '',
      evidenceGrounded: null,
      rewrite: '',
      matched: true,
      source: 'lexical',
    });
  }

  findings.sort((a, b) => {
    const rank = { block: 0, warn: 1 };
    return (rank[a.severity] ?? 2) - (rank[b.severity] ?? 2) || a.ruleId.localeCompare(b.ruleId);
  });

  let penalty = 0;
  let blockCount = 0;
  let warnCount = 0;
  for (const f of findings) {
    // A pass verdict is a recorded check that held. It is listed, but it never
    // costs points and it never pushes the decision away from clear.
    if (f.verdict === 'pass') continue;
    if (f.verdict === null && !f.evidence.length) continue;
    penalty += SEVERITY_WEIGHT[f.severity] ?? 0;
    if (f.severity === 'block') blockCount += 1;
    else warnCount += 1;
  }
  const score = Math.max(0, 100 - penalty);

  let decision = 'clear';
  if (findings.some((f) => f.severity === 'block' && (f.verdict === 'fail' || f.distinctTriggers >= STRONG_MATCH_TRIGGERS))) {
    decision = 'block';
  } else if (findings.some((f) => f.evidence.length > 0 || f.verdict === 'fail' || f.verdict === 'fix')) {
    decision = 'fix';
  }

  return { score, decision, findings, counts: { block: blockCount, warn: warnCount } };
}

const ABSOLUTE_CLAIMS = ['guaranteed', 'risk free', 'instant', 'never', 'always', 'best', 'number one'];

/**
 * Hook diagnostics for a headline or first line. Pure string checks, so the
 * notes explain themselves and the caller decides what to do with them.
 */
export function hookScore(text) {
  const raw = String(text ?? '');
  const lower = raw.toLowerCase();
  const words = tokenize(raw);
  const wordCount = words.length;
  const hasYou = /\b(?:you|your|you're|you’ve|you'll|yourself)\b/i.test(raw);
  const absoluteClaims = ABSOLUTE_CLAIMS.map((phrase) => {
    const re = phraseRe(phrase);
    return re.test(raw) ? { phrase, needsSubstantiation: true } : null;
  }).filter(Boolean);

  const notes = [];
  if (wordCount === 0) notes.push('no copy to score');
  else if (wordCount < 5) notes.push('short hook, fewer than 5 words: little context for a reader');
  else if (wordCount > 20) notes.push('long hook, more than 20 words: the promise gets buried');
  else notes.push('length is in range, 5 to 20 words');

  if (hasYou) notes.push('speaks to the reader directly');
  else notes.push('no second person: the reader is not addressed');

  if (/\d/.test(raw)) notes.push('includes a number');
  else notes.push('no number: specificity is missing');

  if (/[?\uFF1F]/.test(raw)) notes.push('question hook');
  else notes.push('not a question');

  for (const claim of absoluteClaims) {
    notes.push(`absolute claim "${claim.phrase}": needs substantiation before launch`);
  }
  if (!absoluteClaims.length) notes.push('no absolute claim words found');

  return {
    text: raw,
    wordCount,
    hasNumber: /\d/.test(raw),
    isQuestion: /[?\uFF1F]/.test(raw),
    hasYou,
    absoluteClaims,
    needsSubstantiation: absoluteClaims.map((c) => c.phrase),
    notes,
  };
}

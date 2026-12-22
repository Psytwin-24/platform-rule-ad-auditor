import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SAMPLE_POLICY_PACK,
  parsePolicyPack,
  retrieve,
  buildPrompt,
  parseVerdicts,
  normalizeVerdict,
  audit,
  hookScore,
  makeRng,
  matchRule,
  tokenize,
} from '../src/logic.js';

const PACK = `# Test pack

### [T-01] Guarantee wording (block)
platform: search ads
source: test pack
triggers: guaranteed results, guaranteed, risk free
Do not promise outcomes.

### [T-02] Pressure wording (warn)
platform: search ads
source: test pack
triggers: act now, last chance
Only use a deadline that is real.

### [T-03] Hidden fees (block)
platform: landing pages
source: test pack
triggers: fees apply, plus shipping
The price must be reachable without a trap.
`;

const SAMPLE = parsePolicyPack(PACK);

const ruleById = (id) => SAMPLE.rules.find((r) => r.id === id);

test('parses a well formed pack into rule objects', () => {
  assert.equal(SAMPLE.errors.length, 0);
  assert.equal(SAMPLE.rules.length, 3);
  assert.deepEqual(ruleById('T-01'), {
    id: 'T-01',
    platform: 'search ads',
    title: 'Guarantee wording',
    text: 'Do not promise outcomes.',
    severity: 'block',
    triggers: ['guaranteed results', 'guaranteed', 'risk free'],
    source: 'test pack',
  });

  // Severity comes from the heading tail, not from words in the title.
  const { rules: tail, errors: tailErrors } = parsePolicyPack(`### [H-01] Block and warn copy (warn)
triggers: save now
`);
  assert.deepEqual(tailErrors, []);
  assert.equal(tail[0].title, 'Block and warn copy');
  assert.equal(tail[0].severity, 'warn');

  // The shipped sample parses clean and covers three surfaces.
  const { rules, errors } = parsePolicyPack(SAMPLE_POLICY_PACK);
  assert.deepEqual(errors, []);
  assert.equal(rules.length, 8);
  const platforms = new Set(rules.map((r) => r.platform));
  assert.deepEqual([...platforms].sort(), ['landing pages', 'search ads', 'social ads']);
  for (const rule of rules) {
    assert.ok(rule.triggers.length >= 3, `${rule.id} should list triggers`);
    assert.ok(rule.source.length > 0, `${rule.id} should name a source`);
  }
});

test('a malformed pack reports its problems instead of throwing', () => {
  const bad = `### [B-01] No severity here
triggers: foo
body text

### B-02 missing brackets (warn)
triggers: bar

### [B-03] Empty triggers (warn)
platform: search ads
just prose.
`;
  const { rules, errors } = parsePolicyPack(bad);
  assert.equal(rules.length, 2);
  assert.ok(errors.some((e) => e.includes('B-01') && e.includes('severity')));
  assert.ok(errors.some((e) => e.includes('Line 5') && e.includes('heading')));
  assert.ok(errors.some((e) => e.includes('B-03') && e.includes('triggers')));
  assert.equal(rules.find((r) => r.id === 'B-01').severity, '');
  assert.equal(rules.find((r) => r.id === 'B-02'), undefined);
});

test('duplicate ids and unknown severities are reported as errors', () => {
  const dup = `### [D-01] First (warn)
triggers: alpha

### [D-01] Second (block)
triggers: beta
`;
  const { rules, errors } = parsePolicyPack(dup);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].title, 'First');
  assert.ok(errors.some((e) => e.includes('duplicate rule id D-01')));

  const bad = `### [S-01] Soft wording (info)
triggers: maybe
`;
  const soft = parsePolicyPack(bad);
  assert.equal(soft.rules[0].severity, '');
  assert.ok(soft.errors.some((e) => e.includes('unknown severity "info"')));
});

test('tokenize lowercases and keeps inner hyphens and apostrophes', () => {
  assert.deepEqual(tokenize('Risk-Free, Don\'t wait: 2x results!'), ['risk-free', 'don\'t', 'wait', '2x', 'results']);
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize(null), []);
});

test('evidence offsets slice back to the exact phrase', () => {
  const text = 'Our plan gives Guaranteed Results and it is RISK-FREE. Guaranteed.';
  const spans = matchRule(ruleById('T-01'), text);
  assert.ok(spans.length >= 3);
  for (const span of spans) {
    const slice = text.slice(span.start, span.end);
    assert.equal(slice.toLowerCase().replace(/-/g, ' '), span.trigger);
    assert.equal(slice.match(/[a-z]+/gi)[0].toLowerCase(), span.trigger.split(/\s+/)[0]);
  }
  assert.equal(spans.some((s) => s.trigger === 'risk free' && text.slice(s.start, s.end) === 'RISK-FREE'), true);

  // Whole phrase, case insensitive, no partial word hits.
  const rule = ruleById('T-01');
  assert.deepEqual(matchRule(rule, 'guaranteedly'), []);
  const one = matchRule(rule, 'guaranteed results');
  assert.equal(one.length, 1, 'the short trigger inside the long phrase is the same span');
  assert.equal(one[0].trigger, 'guaranteed results');
});

test('retrieve ranks the rule with the most triggers first', () => {
  const creative = 'Act now, last chance: guaranteed results, guaranteed, and fees apply.';
  const top = retrieve(creative, SAMPLE.rules, 1);
  assert.equal(top.length, 1);
  assert.equal(top[0].id, 'T-01');
  assert.equal(top[0].score, 2);
  assert.equal(top[0].evidence.length, 2);
  assert.deepEqual(top[0].evidence.map((e) => e.trigger), ['guaranteed results', 'guaranteed']);
});

test('retrieve needs two separate phrases inside one rule for a score of 2', () => {
  const top = retrieve('guaranteed results', SAMPLE.rules, 3);
  assert.equal(top[0].id, 'T-01');
  assert.equal(top[0].score, 1);
  const two = retrieve('guaranteed results, fully guaranteed', SAMPLE.rules, 3);
  assert.equal(two[0].score, 2);
});

test('retrieve is deterministic and leaves the input array alone', () => {
  const creative = 'Guaranteed results. Fees apply. Act now.';
  const before = SAMPLE.rules.map((r) => r.id);
  const a = retrieve(creative, SAMPLE.rules, 3);
  const b = retrieve(creative, SAMPLE.rules, 3);
  assert.deepEqual(a.map((x) => x.id), b.map((x) => x.id));
  assert.deepEqual(a.map((x) => x.score), b.map((x) => x.score));
  assert.deepEqual(SAMPLE.rules.map((r) => r.id), before);
  // Ties fall back to pack order, so T-01 comes before T-03 at equal score.
  const tied = retrieve('guaranteed results and fees apply', SAMPLE.rules, 3);
  assert.deepEqual(tied.map((x) => x.id), ['T-01', 'T-03', 'T-02']);
});

test('retrieve honours k and handles empty input', () => {
  assert.equal(retrieve('guaranteed', SAMPLE.rules, 0).length, 0);
  assert.equal(retrieve('guaranteed', SAMPLE.rules, 99).length, 3);
  assert.deepEqual(retrieve('', SAMPLE.rules, 2).map((x) => x.score), [0, 0]);
});

test('buildPrompt includes every supplied rule, no other id, and the output shape', () => {
  const supplied = [ruleById('T-01'), ruleById('T-02')];
  const prompt = buildPrompt({
    creative: 'Guaranteed results today',
    landingPage: 'Fees apply at checkout',
    rules: supplied,
  });
  assert.equal(prompt.includes('T-03'), false, 'a rule that was not supplied must not leak in');
  assert.equal(prompt.includes('fees apply'), false);
  for (const rule of supplied) {
    assert.ok(prompt.includes(rule.text), `body text for ${rule.id} is missing`);
    assert.ok(prompt.includes(rule.id));
    assert.ok(prompt.includes(rule.title));
  }
  assert.ok(prompt.includes('Guaranteed results today'));
  assert.ok(prompt.includes('Fees apply at checkout'));
  assert.equal(String(prompt), prompt.toString());
  assert.ok(prompt.length > 200);
  assert.deepEqual(prompt.allowedIds, ['T-01', 'T-02']);

  const full = buildPrompt({ creative: 'x', landingPage: 'y', rules: SAMPLE.rules });
  for (const key of ['rule_id', 'verdict', 'evidence', 'rewrite', '"pass", "fail" or "fix"']) {
    assert.ok(full.includes(key), `prompt is missing ${key}`);
  }
  assert.ok(full.includes('Only the supplied rule ids may be cited'));
  assert.ok(full.includes('T-01, T-02, T-03'));
  assert.ok(full.includes('single JSON object'));

  const empty = buildPrompt({ creative: 'hello', landingPage: '', rules: [] });
  assert.ok(empty.includes('(no rules supplied)'));
  assert.ok(empty.includes('(none)'));
  assert.deepEqual(empty.allowedIds, []);
});

test('parseVerdicts drops an invented rule id and counts it', () => {
  const reply = JSON.stringify({
    verdicts: [
      { rule_id: 'T-01', verdict: 'fail', evidence: 'guaranteed results', rewrite: 'Measured results' },
      { rule_id: 'MADE-UP-9', verdict: 'fail', evidence: 'nothing', rewrite: '' },
      { rule_id: 'T-99', verdict: 'fix' },
    ],
  });
  const out = parseVerdicts(reply, ['T-01', 'T-02']);
  assert.equal(out.parsed, true);
  assert.equal(out.hallucinated, 2);
  assert.equal(out.verdicts.length, 1);
  assert.equal(out.verdicts[0].rule_id, 'T-01');
  assert.deepEqual(Object.keys(out.verdicts[0]), ['rule_id', 'verdict', 'evidence', 'rewrite']);
});

test('parseVerdicts tolerates a fenced block, a bare object, and a top level array', () => {
  const reply = `Sure, here is the audit.

\`\`\`json
{
  "verdicts": [
    {"rule_id": "T-02", "verdict": "fix", "evidence": "act now", "rewrite": "Book before Friday"}
  ]
}
\`\`\`

Let me know if you want the other rules checked.`;
  const fenced = parseVerdicts(reply, ['T-01', 'T-02']);
  assert.equal(fenced.parsed, true);
  assert.equal(fenced.hallucinated, 0);
  assert.deepEqual(fenced.verdicts, [
    { rule_id: 'T-02', verdict: 'fix', evidence: 'act now', rewrite: 'Book before Friday' },
  ]);

  const bare = '{"verdicts":[{"rule_id":"T-01","verdict":"pass"}]}';
  assert.equal(parseVerdicts(bare, ['T-01']).verdicts[0].verdict, 'pass');
  const array = '[{"rule_id":"T-01","verdict":"fail","evidence":"guaranteed"}]';
  assert.equal(parseVerdicts(array, ['T-01']).verdicts[0].verdict, 'fail');
});

test('parseVerdicts normalizes verdict spellings and defaults to fix', () => {
  assert.equal(normalizeVerdict('PASSED'), 'pass');
  assert.equal(normalizeVerdict('Blocked'), 'fail');
  assert.equal(normalizeVerdict('violation'), 'fail');
  assert.equal(normalizeVerdict('needs-fix'), 'fix');
  assert.equal(normalizeVerdict('  Revise '), 'fix');
  assert.equal(normalizeVerdict('something else'), 'fix');
  assert.equal(normalizeVerdict(undefined), 'fix');
  const reply = '{"verdicts":[{"rule_id":"T-01","verdict":"BLOCK"},{"rule_id":"T-02","verdict":"needs rewrite"}]}';
  const out = parseVerdicts(reply, ['T-01', 'T-02']);
  assert.deepEqual(out.verdicts.map((v) => v.verdict), ['fail', 'fix']);
});

test('parseVerdicts reports a reply it cannot read instead of guessing', () => {
  const prose = parseVerdicts('I could not find any issues in this ad.', ['T-01']);
  assert.equal(prose.parsed, false);
  assert.deepEqual(prose.verdicts, []);
  assert.ok(prose.error.includes('no JSON object'));
  const empty = parseVerdicts('   ', ['T-01']);
  assert.equal(empty.parsed, false);
  assert.equal(empty.hallucinated, 0);
});

test('audit scores 100 and clears when nothing matches, and a pass verdict costs nothing', () => {
  const clean = audit({ creative: 'A plain sentence about a chair.', landingPage: 'A page about the chair.', rules: SAMPLE.rules, verdicts: [] });
  assert.equal(clean.score, 100);
  assert.equal(clean.decision, 'clear');
  assert.deepEqual(clean.findings, []);

  const verdicts = [{ rule_id: 'T-02', verdict: 'pass', evidence: '', rewrite: '' }];
  const passed = audit({ creative: 'A quiet line', landingPage: '', rules: SAMPLE.rules, verdicts });
  assert.equal(passed.findings.length, 1);
  assert.equal(passed.findings[0].verdict, 'pass');
  assert.equal(passed.score, 100);
  assert.equal(passed.decision, 'clear');
});

test('audit drops 35 for a block rule and 15 for a warn rule', () => {
  const blockOnly = audit({ creative: 'Guaranteed results', landingPage: '', rules: SAMPLE.rules, verdicts: [] });
  assert.equal(blockOnly.score, 65);
  assert.equal(blockOnly.decision, 'fix');
  const warnOnly = audit({ creative: 'Act now', landingPage: '', rules: SAMPLE.rules, verdicts: [] });
  assert.equal(warnOnly.score, 85);
  assert.equal(warnOnly.decision, 'fix');
});

test('audit score is monotonic as block findings are added', () => {
  const landing = 'Fees apply on every order';
  const base = audit({ creative: 'A quiet line', landingPage: '', rules: SAMPLE.rules, verdicts: [] });
  const one = audit({ creative: 'A quiet line', landingPage: landing, rules: SAMPLE.rules, verdicts: [] });
  const both = audit({ creative: 'Guaranteed results', landingPage: landing, rules: SAMPLE.rules, verdicts: [] });
  assert.ok(one.score < base.score, `${one.score} should be under ${base.score}`);
  assert.ok(both.score < one.score, `${both.score} should be under ${one.score}`);
  assert.equal(base.score - one.score, 35);
  assert.equal(one.score - both.score, 35);

  // The sample pack can spend 200 points (4 x 35 and 4 x 15), so the floor shows.
  const full = parsePolicyPack(SAMPLE_POLICY_PACK).rules;
  const everyRuleMatched = audit({
    creative: 'Guaranteed results, risk free. Best in the world, number one. Act now, last chance. Before and after. As seen on tv, doctors recommend.',
    landingPage: 'Are you overweight? Fees apply, plus shipping. Coming soon.',
    rules: full,
    verdicts: [],
  });
  assert.equal(everyRuleMatched.findings.length, 8);
  assert.equal(everyRuleMatched.score, 0);
  assert.equal(everyRuleMatched.decision, 'block');
});

test('audit reaches block on a strong lexical match alone, or one trigger plus a fail verdict', () => {
  // Two separate block triggers from T-01, no verdicts supplied.
  const strong = audit({ creative: 'Guaranteed results, risk free', landingPage: '', rules: SAMPLE.rules, verdicts: [] });
  assert.equal(strong.findings[0].ruleId, 'T-01');
  assert.equal(strong.findings[0].distinctTriggers, 2);
  assert.equal(strong.decision, 'block');
  assert.equal(strong.score, 65);

  const verdicts = [{ rule_id: 'T-03', verdict: 'fail', evidence: 'fees apply', rewrite: 'Fee included' }];
  const failed = audit({ creative: '', landingPage: 'fees apply', rules: SAMPLE.rules, verdicts });
  assert.equal(failed.findings.length, 1);
  assert.equal(failed.findings[0].source, 'model');
  assert.equal(failed.findings[0].evidenceGrounded, true, 'a 10 character quote found in the landing page is grounded');
  assert.equal(failed.decision, 'block');
  assert.equal(failed.score, 65);

  // Short quotes and quotes that are not in either source are called out.
  const short = audit({
    creative: '',
    landingPage: 'fees apply',
    rules: SAMPLE.rules,
    verdicts: [{ rule_id: 'T-03', verdict: 'fix', evidence: 'fees', rewrite: '' }],
  });
  assert.equal(short.findings[0].evidenceGrounded, null);
  const invented = audit({
    creative: 'A quiet line',
    landingPage: 'another quiet line',
    rules: SAMPLE.rules,
    verdicts: [{ rule_id: 'T-03', verdict: 'fix', evidence: 'free delivery today', rewrite: '' }],
  });
  assert.equal(invented.findings[0].evidenceGrounded, false);
});

test('audit stays at fix for one block trigger and no fail verdict', () => {
  const out = audit({ creative: 'Guaranteed results', landingPage: 'Act now', rules: SAMPLE.rules, verdicts: [] });
  assert.equal(out.decision, 'fix');
  assert.equal(out.score, 50);
  assert.deepEqual(out.findings.map((f) => f.ruleId), ['T-01', 'T-02']);
});

test('audit ignores verdicts for rules outside the supplied set and keeps the longest evidence spans', () => {
  const verdicts = [{ rule_id: 'T-03', verdict: 'fail' }];
  const out = audit({ creative: '', landingPage: '', rules: [ruleById('T-01')], verdicts });
  assert.deepEqual(out.findings, []);
  assert.equal(out.score, 100);

  const overlap = audit({ creative: 'guaranteed results', landingPage: '', rules: SAMPLE.rules, verdicts: [] });
  assert.equal(overlap.findings[0].distinctTriggers, 1);
  assert.equal(overlap.decision, 'fix');
});

test('hookScore reports words, number, question and second person, and handles empty input', () => {
  const q = hookScore('Is your team still paying 40 percent too much for stock photos?');
  assert.equal(q.wordCount, 12);
  assert.equal(q.hasNumber, true);
  assert.equal(q.isQuestion, true);
  assert.equal(q.hasYou, true);
  assert.deepEqual(q.needsSubstantiation, []);

  const plain = hookScore('Chair for sale');
  assert.equal(plain.wordCount, 3);
  assert.equal(plain.hasNumber, false);
  assert.equal(plain.isQuestion, false);
  assert.equal(plain.hasYou, false);
  assert.ok(plain.notes.some((n) => n.includes('short hook')));

  const empty = hookScore('');
  assert.equal(empty.wordCount, 0);
  assert.deepEqual(empty.needsSubstantiation, []);
  assert.ok(empty.notes[0].includes('no copy'));
});

test('hookScore flags absolute claims for substantiation without matching inside words', () => {
  const h = hookScore('Guaranteed results, always the best and never risk free');
  assert.deepEqual(h.needsSubstantiation, ['guaranteed', 'risk free', 'never', 'always', 'best']);
  assert.equal(h.absoluteClaims.length, 5);
  assert.ok(h.absoluteClaims.every((c) => c.needsSubstantiation === true));
  assert.equal(h.absoluteClaims.some((c) => c.phrase === 'number one'), false);

  const numbered = hookScore('We are number one, instant shipping, instant support');
  assert.deepEqual(numbered.needsSubstantiation, ['instant', 'number one']);

  const partial = hookScore('A guarantee is not a guarantee');
  assert.equal(partial.needsSubstantiation.includes('guaranteed'), false);
  assert.equal(hookScore('Bestowed by the council').needsSubstantiation.length, 0);
});

test('makeRng returns the same sequence for the same seed', () => {
  const a = makeRng(42);
  const b = makeRng(42);
  const seqA = [a(), a(), a(), a(), a()];
  const seqB = [b(), b(), b(), b(), b()];
  assert.deepEqual(seqA, seqB);
  assert.ok(seqA.every((x) => x >= 0 && x < 1));
  const c = makeRng(43);
  assert.notDeepEqual(seqA, [c(), c(), c(), c(), c()]);
  const d = makeRng(0);
  assert.ok(d() >= 0 && d() < 1);
});

test('a full run from pack to decision holds together', () => {
  const { rules, errors } = parsePolicyPack(SAMPLE_POLICY_PACK);
  assert.deepEqual(errors, []);
  const creative = 'Are you overweight? Lose weight fast with guaranteed results. Act now.';
  const landingPage = 'Fees apply. Contact us later.';
  const top = retrieve(`${creative} ${landingPage}`, rules, 4);
  const supplied = top.map((t) => t.rule);
  const prompt = buildPrompt({ creative, landingPage, rules: supplied });
  const allowed = supplied.map((r) => r.id);
  assert.ok(allowed.includes('SOC-02'));
  assert.ok(allowed.includes('SRCH-01'));
  assert.ok(prompt.includes('SRCH-01'));
  const reply = '```json\n' + JSON.stringify({
    verdicts: [
      { rule_id: 'SRCH-01', verdict: 'block', evidence: 'guaranteed results', rewrite: 'Results vary by plan' },
      { rule_id: 'GHOST-1', verdict: 'fix' },
    ],
  }) + '\n```';
  const { verdicts, hallucinated } = parseVerdicts(reply, allowed);
  assert.equal(hallucinated, 1);
  assert.equal(verdicts.length, 1);
  const result = audit({ creative, landingPage, rules: supplied, verdicts });
  assert.equal(result.decision, 'block');
  assert.ok(result.score < 100, `score ${result.score} should have dropped`);
  assert.equal(result.counts.block, 2);
  assert.equal(result.counts.warn, 2);
  assert.ok(result.findings.some((f) => f.ruleId === 'SRCH-01' && f.verdict === 'fail'));
  assert.ok(result.findings.some((f) => f.ruleId === 'SOC-02' && f.verdict === null && f.evidence.length > 0));
});

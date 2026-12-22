# Platform-Rule Ad and Content Auditor

I built this because ad policy review was the step of a launch that always got squeezed. The copy ships, the landing page goes live, and a week later someone notices that the hook promises "guaranteed results" and the page mentions fees only at checkout. Feeds rank on relevance too, so a weak promise with no matching page is a slow leak in spend.

The library here is the part around the model, not the model. It parses a policy pack into rule cards, pulls the rules that touch a given creative, writes a prompt that pins the answer to exact quotes, and checks the reply before anyone acts on it. Everything is deterministic vanilla JavaScript. The demo page runs the same code in the browser.

## What the checks pin down

I wrote 24 tests and most of them guard small things that would quietly go wrong.

A rule heading is `### [ID] Title (severity)`, and severity comes from the parentheses at the end of the heading. `### [H-01] Block and warn copy (warn)` is a warn rule, not a block rule. A duplicate id is an error and the first rule kept. A severity the parser does not know (`info`, say) is an error and leaves the field empty instead of guessing.

Evidence is an offset pair, and `text.slice(start, end)` has to return the phrase exactly as it was written. "Guaranteed Results" slices back with its capitals, and "RISK-FREE" matches the trigger "risk free". Phrases do not match inside longer words: `guaranteedly` is not a hit, and `Bestowed` is not `best`.

Then there is the one that decides a block. A rule with triggers `guaranteed results` and `guaranteed` scores 1 on the text "guaranteed results", not 2. The shorter span nests inside the longer one, so it is dropped. To reach 2 you need two separate phrases, for example "guaranteed results, fully guaranteed". Retrieval sorts on that score, then on the share of text covered, then on pack order, and it does not mutate the input array.

The prompt is checked for leakage. Supply two rules and the third id must not appear anywhere in the string. The final test runs the whole path from the sample pack through retrieval, prompt, a fenced reply with one invented rule id, and lands on a block with 2 block findings and 2 warn findings.

## How the audit works

1. Parse. `parsePolicyPack(text)` reads headings and fields into `{id, platform, title, text, severity, triggers, source}` and collects problems in `errors` rather than throwing. The sample pack has 8 rules: 3 search ad, 3 social ad, 2 landing page.
2. Retrieve. `retrieve(text, rules, k)` calls `matchRule` on every rule, ranks by distinct trigger count and then coverage, and returns `{rule, id, score, coverage, evidence}` for the top k. This is the pre-filter: it decides which rules earn prompt space.
3. Prompt. `buildPrompt({creative, landingPage, rules})` prints the full text of each supplied rule, the allowed ids, and the output contract. One JSON object with a `verdicts` array, each entry holding `rule_id`, `verdict`, `evidence`, `rewrite`. It also carries `allowedIds` on the returned text so you can pass the same list to `parseVerdicts` without rebuilding it; it is a boxed string, so `prompt.length` and `prompt.includes` work as usual while `typeof prompt` is `object`.
4. Validate. `parseVerdicts(modelText, allowedIds)` finds the JSON behind a fence or prose, keeps only verdicts whose `rule_id` is on the list, and counts the rest as `hallucinated`. `BLOCK` becomes `fail`, `needs-fix` and `rewrite` become `fix`, an unmapped word becomes `fix` rather than vanishing.
5. Decide. `audit({creative, landingPage, rules, verdicts})` starts at 100, takes 35 off per block finding and 15 per warn, and floors at 0. The sample pack can spend 200, so the floor is reachable and a test hits it. Decision is `block` when a block rule fails or shows 2 or more separate phrases, `fix` when anything else matched, `clear` when nothing did. A `pass` verdict is listed but costs nothing.

`hookScore(text)` is separate from the policy side. It reports word count, whether there is a number, whether it is a question, whether it addresses the reader as "you", and flags `guaranteed`, `risk free`, `instant`, `never`, `always`, `best`, `number one` as claims that need substantiation. It is whole word and whole phrase matching, so `risk-free` counts.

## Run it

```
node --test
```

24 tests, no dependencies, Node 20 or newer.

```
python3 -m http.server 8000
```

Then open `http://localhost:8000/`. The page needs to be served over HTTP because it loads `src/logic.js` as a module. Edit the creative or the landing page and the score, decision, findings table, hook panel, prompt and validated verdicts all recompute on input. The reply box starts with a sample that cites `LP-99`, an id no pack defines, so the panel opens with one dropped verdict.

I left the model call out on purpose. To wire it up, take `buildPrompt(...)` to your provider, pass its `allowedIds` into `parseVerdicts(reply, allowedIds)`, then `audit(...)`.

## What this is not

The matcher is lexical. It knows trigger phrases and nothing about meaning. A rule that says "no misleading urgency" will miss a clever one, and a hit is a reason to look, not a verdict. That is why retrieval is called a pre-filter and why the prompt includes the full rule text: the model is meant to read the rule, the matcher only decides which rules are worth showing it.

The rules in `SAMPLE_POLICY_PACK` are illustrative and I wrote them in neutral language. They are not copied from any platform's policy pages, and they are not legal advice. Any real pack needs a person to read the current policy, decide what triggers a rule, and keep it dated. I have not tested this against a live policy page.

The demo does not call a model. The findings with no verdict are lexical matches only. A pass verdict is trusted as given, and the quote check only says whether a quote of 8 characters or more appears in the creative or the landing page; it does not prove the quote supports the verdict. Shorter quotes are left unmarked. If you need that last step, a human reads the finding.

## License

MIT. See `LICENSE`.

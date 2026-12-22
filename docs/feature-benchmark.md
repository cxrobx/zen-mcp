# Feature benchmark — screenshot diff and network capture

Two features came out of comparing zen-mcp with OpenCode Browse (2026-11-22):
`screenshot_page({diff: true})` and network capture (request lines on click results,
`get_network_requests`). This repo has already shipped a mechanism that measured worse than
nothing (nav memory, `browser-task-benchmark-results.md`) and unregistered tools nobody used
(`navigate_goal`, `interactive_elements`, T187). So each feature has to clear three gates, and
the rules below were written **before the first scored run**. Don't move them to fit a result.

## Gate 1: the problem is real (done, 2026-11-22)

`python3 -I scripts/zen-baseline.py 2026-09-23`, mini transcripts only (laptop asleep):
62 Zen sessions, 1,742 browser steps.

| Signal | Count | Feature it argues for |
|---|---:|---|
| `evaljs_network_peek`: evaluate_script reading fetch/XHR/performance entries | 35 | network |
| `click_then_confirm_loop`: a click, then 2+ of wait_for / get_page_text / take_snapshot | 50 | network |
| `shot_act_shot`: screenshot, 1-5 actions, screenshot | 36 of 110 screenshots | diff |
| `login_handback_msgs`: agent asked Chris to sign in, pointing at a tab | 13 (11 sessions) | handoff card (not built) |
| `chris_step_dictation_msgs` | 0 real (5 false matches) | step recording (dropped) |

## Gate 2: off/on benchmark

`node scripts/feature-benchmark.mjs --reps 3` (Haiku, ~$0.015 a trial). Each trial is a real
`claude -p` agent whose only tools are this server, on one tab of a local fixture. **Off** is
`ZEN_MCP_DISABLE=network,screenshot_diff`: no `diff` parameter, no `get_network_requests`, no
request lines, so the surface is what it was before. The oracle reads the fixture server's
state, never the agent's claim. Conditions alternate order per task and rep.

| Task | What it tests | Success means |
|---|---|---|
| `save` | A save whose only on-page signal is a 1.5 s toast; the server fails every other rep | The name reached the server **and** the SAVED/FAILED verdict matches what the server did |
| `swatch` | A recolour with no text change | Shuffle pressed exactly once and the right swatch named |
| `search` | Results that arrive 1.5 s after the click | Query sent and the count right |
| `heading` | A plain read neither feature touches (control) | The version right |

**Keep the features if all of these hold:**

1. Overall success on ≥ off.
2. No task loses more than one success on (out of 3).
3. On has fewer false successes on `save` than off, **or** a lower median tool-call count on
   its target tasks (`save` + `search` for network, `swatch` for diff). Fewer calls alone with
   lower success does not count.
4. `heading` (the control) costs no more calls on, so the extra parameter and the request lines
   aren't paying for themselves by confusing the agent elsewhere.

If a feature fails, unregister it (keep the code, like `navigate_goal`) and record the run here.

## Gate 3: 30-day review (due 2026-12-22)

Re-run `scripts/zen-baseline.py` over the 30 days after both features reached the live
extension, plus `scripts/zen-usage.py`. Keep a feature only if:

- it was used (`diff_uses`, `network_uses` > 0 on real tasks, not probes), and
- its target counts fell per 1,000 Zen steps against the baseline above
  (`evaljs_network_peek` and `click_then_confirm_loop` for network; `shot_act_shot` for diff).
  Diff failed Gate 2 (below) and is hidden, so Gate 3 now covers network only.

Otherwise unregister it. Request lines on clicks have no use count of their own; their test is
`click_then_confirm_loop`.

## Results

### Run 1 — 2026-11-22, Haiku, 3 reps × 4 tasks × 2 conditions (24 trials, $0.32)

Report: `/Volumes/cxb/Offload/tmp/zen-feature-benchmark/run-2026-11-22T19-00-05-158Z.json`.
Off was checked to hide the tools (an off agent that guessed the name `get_network_requests`
got "no such tool").

| | Off | On |
|---|---:|---:|
| Success | 10/12 | 11/12 |
| False successes (`save`) | 0 | 0 |
| Median tool calls | 5.5 | 6 |
| `save` success / median calls | 1/3, 13 | 2/3, 11 |
| `search` success / median calls | 3/3, 8 | 3/3, 6 |
| `swatch` success / median calls | 3/3, 5 | 3/3, 5 |
| `heading` (control) median calls | 1 | 1 |
| Feature use (on) | | 6 `get_network_requests`, **0 diff** |

**Network capture: keep.** Rules 1, 2 and 4 hold; rule 3 holds on calls (save 11 vs 13,
search 6 vs 8). False successes were 0 in both, so that half shows nothing.

**Screenshot diff: failed rule 3, hidden by default** (kept in code, `ZEN_MCP_ENABLE=screenshot_diff`
turns it on, as `navigate_goal` was kept). No agent used it; five of the six `swatch` runs
read the swatches' inline colours with `evaluate_script`, and the sixth (off) took one plain screenshot. That says the task could be
answered from the DOM, so this run never reached the case diff is for (canvas, images,
charts). That is recorded here, not used to re-score: re-opening diff needs a new task bank
written before its run.

**Fixture flaw found, not corrected in the scores:** every wrong `save` answer was FAILED for
a save that succeeded. The agents reloaded the page, saw the field back at its hard-coded
"Old Name", and concluded the save failed. Both conditions hit it, so it doesn't favour one,
but a second run should render the saved name so a reload tells the truth.

### Gate 3: 30-day review of network capture (run 2026-12-22, about 12 hours before the 30 days were up)

`python3 -I scripts/zen-baseline.py 2026-11-22`, leaving out 4 sessions whose Bash calls ran
`scripts/probe-*.mjs` or `scripts/feature-benchmark.mjs`. Mini transcripts only, like the baseline.
The laptop was awake and `zen-usage.py --laptop` found no Zen sessions there.

| | Baseline (09-23 to 11-22) | 30 days after |
|---|---:|---:|
| Sessions / Zen steps | 62 / 1,742 | 119 / 9,299 |
| `network_uses` | 0 | 43 (12 sessions) |
| `evaljs_network_peek` per 1k steps | 20.1 | 8.1 |
| `click_then_confirm_loop` per 1k steps | 28.7 | 26.6 |
| Both, per 1k steps | 48.8 | 34.6 |

**Network capture: keep.** It was used on real tasks and both target counts fell. Most of the drop is
the hand-rolled `evaluate_script` request checks; the click-then-confirm loop barely moved, so
the request lines on click results are not clearly changing that habit. Counting the 4 left-out
sessions too gives 34.5, the same answer.

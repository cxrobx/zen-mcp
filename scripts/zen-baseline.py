#!/usr/bin/env python3
"""How often the problems screenshot diff and network capture target show up in Zen sessions.

  python3 -I scripts/zen-baseline.py [YYYY-MM-DD]   # since that date (UTC), default all

Reads Claude Code transcripts on this Mac and prints counts only, never transcript text. Run it
before a feature ships and again 30 days after; the same counts must fall for the feature to
have earned its place (see docs/feature-benchmark.md).
  shot_act_shot              screenshot -> 1-5 actions -> screenshot (eyeballing a change)
  evaljs_network_peek        evaluate_script reading fetch/XHR/performance entries itself
  click_then_confirm_loop    a click followed by 2+ of wait_for/get_page_text/take_snapshot
  login_handback_msgs        the agent asked Chris to sign in, pointing at a browser tab
  chris_step_dictation_msgs  Chris typed click-by-click steps (step recording's case; ~0)
  diff_uses / network_uses   the new features' own use
"""
import glob, json, os, re, sys, datetime as dt, collections as C

since = dt.datetime.fromisoformat(sys.argv[1] + "T00:00:00+00:00") if len(sys.argv) > 1 else None
ACT = {"click", "click_by_uid", "fill", "fill_by_uid", "fill_form_by_uid", "type", "press_key",
       "select_option", "drag", "drag_by_uid_to_uid", "hover", "hover_by_uid", "scroll"}
NETJS = re.compile(r"fetch\(|XMLHttpRequest|performance\.getEntries|getEntriesByType|PerformanceObserver")
LOGIN_ASK = re.compile(r"(log ?in|sign ?in|2fa|two-factor|verification code|captcha|re-?auth|session (has )?expired|signed out)", re.I)
ASKY = re.compile(r"(you('ll| will)? need to|can you|please|once you('ve)?|let me know when|hand(ing)? (it )?back|over to you)", re.I)
TAB = re.compile(r"(in Zen|the tab|that tab|this tab|in the browser|foreground)", re.I)
STEPS = re.compile(r"\b(click|tap|press|go to|open)\b.*\b(then|and then|next|after that)\b", re.I)

sessions = {}
for f in glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl")):
    ev = []
    try:
        lines = open(f, errors="ignore").readlines()
    except OSError:
        continue
    if not any("mcp__zen" in l for l in lines):
        continue
    for line in lines:
        try:
            m = json.loads(line)
        except ValueError:
            continue
        ts = m.get("timestamp")
        if not ts:
            continue
        t = dt.datetime.fromisoformat(ts.replace("Z", "+00:00"))
        if since and t < since:
            continue
        content = (m.get("message") or {}).get("content")
        if m.get("type") == "user" and isinstance(content, str):
            ev.append(("user_text", content, t))
        if not isinstance(content, list):
            continue
        for c in content:
            if not isinstance(c, dict):
                continue
            if m.get("type") == "assistant" and c.get("type") == "tool_use":
                n = c.get("name", "")
                if re.match(r"mcp__zen[\w-]*__", n):
                    tool = n.split("__")[-1]
                    inp = c.get("input") or {}
                    if tool == "batch":
                        for s in inp.get("steps") or []:
                            ev.append(("zen", s.get("tool", ""), s.get("args") or {}, t))
                    else:
                        ev.append(("zen", tool, inp, t))
            elif m.get("type") == "assistant" and c.get("type") == "text":
                ev.append(("asst_text", c.get("text", ""), t))
            elif m.get("type") == "user" and c.get("type") == "text":
                ev.append(("user_text", c.get("text", ""), t))
    if any(e[0] == "zen" for e in ev):
        sessions[f] = ev

k = C.Counter()
for f, ev in sessions.items():
    k["sessions"] += 1
    zen = [e for e in ev if e[0] == "zen"]
    k["zen_steps"] += len(zen)
    k["screenshots"] += sum(1 for e in zen if e[1] == "screenshot_page")
    k["diff_uses"] += sum(1 for e in zen if e[1] == "screenshot_page" and e[2].get("diff"))
    k["network_uses"] += sum(1 for e in zen if e[1] == "get_network_requests")
    # screenshot -> 1..5 actions -> screenshot (a "did it change?" visual check)
    last_shot, acts = None, 0
    for e in zen:
        if e[1] == "screenshot_page":
            if last_shot is not None and 1 <= acts <= 5:
                k["shot_act_shot"] += 1
            last_shot, acts = e, 0
        elif e[1] in ACT:
            acts += 1
    # network: JS peeking at requests; action followed by a wait/reread loop
    for i, e in enumerate(zen):
        if e[1] == "evaluate_script" and NETJS.search(json.dumps(e[2])):
            k["evaljs_network_peek"] += 1
        if e[1] in {"click", "click_by_uid"}:
            nxt = [x[1] for x in zen[i + 1:i + 4]]
            if nxt.count("wait_for") + nxt.count("get_page_text") + nxt.count("take_snapshot") >= 2:
                k["click_then_confirm_loop"] += 1
    # handoff: assistant asks Chris to log in / 2FA in a zen session
    asks = [e for e in ev if e[0] == "asst_text" and LOGIN_ASK.search(e[1]) and ASKY.search(e[1]) and TAB.search(e[1])]
    k["login_handback_msgs"] += len(asks)
    k["sessions_with_login_handback"] += 1 if asks else 0
    # recording: Chris dictating click-steps in a zen session
    steps = [e for e in ev if e[0] == "user_text" and len(e[1]) < 2000 and STEPS.search(e[1])]
    k["chris_step_dictation_msgs"] += len(steps)
    k["sessions_with_step_dictation"] += 1 if steps else 0

for key, v in k.items():
    print(f"{key:32s} {v}")

# Mixing

Rules for new plans and renders. They apply to any local DnB folder. They are not locked to a particular crate, title, or accepted hour.

## Defaults

- Phrase windows are scored for energy continuity. After the usual downbeat snap, joins also search nearby beat/bar slips so overlapping kicks, snares, and vocals share a grid. Sequential joins use the supported kit-on shape. Timing is `rateRegionsVersion: 2`.
- `qualityPolicy: "strict"` — refuse unexplained risky/unknown keys and unexplained crossfades.
- Omit `targetBpm`. Each overlap beatmatches at the pair tempo, and from the first aligned join onward the mix runs on a **chain tempo lock**: every later pair targets the outgoing deck's effective BPM, which carries the opening pair's tempo forward. Decks join that tempo as the mix proceeds instead of pulling the chain back toward native tempos. A tempo-mismatch crossfade leaves both decks native and re-anchors the chain at the next track's tempo. Featured bodies stay native. An explicit `targetBpm` is an additional opt-in lock on top.
- `dropAnchored: true` so the incoming drop lands at overlap end.
- The set-plan path picks `phrase_mix` whenever both grids are usable, tempo is within ±3%, and the overlap-local grooves are structurally compatible; a syncopation conflict in the actual overlap crossfades instead (`groove-syncopation-conflict`, measured over the join's real bar count from each side's mix-out/mix-in). Automatic `bass_swap` requires a **decisive** kick-placement conflict (`PLANNER_BASS_SWAP_TRIGGER_GROOVE = −0.45`, audition-calibrated October 2026: mild negatives were noise, and phrase_mix — which preserves volume and energy — is preferred whenever the blend works); bass swaps also enter through approved recipes or `plan_transition` / `update_set_plan`. Crossfade is the mismatch fallback everywhere.

## Joins

- Compare 32-, 16- and 8-bar windows on the actual source material. The drop-anchored search considers up to 16 candidates and aligns up to 12. Prefer 16/32 bars within the best feasibility tier; an 8-bar window can win when longer ones fail. A late first drop (after 90 s) needs enough body or a breakdown entry for 32 bars.
- Onset-lock then tries ±1–8 beats (or whole bars when only bar energy exists). It keeps the incoming drop at overlap end and moves mix-out when a nearby slip makes the two drumlines lock. Beat profiles are anchored to bar 0 (bars are collected from the first downbeat) so a downbeat phase cannot inject a bogus slip, and only the sub-beat part of the downbeat snap is added on top — a whole-beat slip never discards it. Downbeat labels alone are not enough: a one-beat kick/snare swap still looks “on grid.”
- Drop-anchored landing: incoming already running, first labeled drop at overlap end. Without a usable drop candidate the planner falls back to the standard phrase-window logic.
- Complementary quiet-tail prefers 16-bar `lift`. Sequential and landing stay `sustain`.
- Stretch is **join only** (Rubber Band R3 when present). Do not stretch whole tracks.
- Conservative harmonic = same key, relative, or adjacent same-mode. Unknown is not compatible.

## Quality

A plan must be structurally valid, non-partial and pass quality. For 15/30/60 minutes, the planner aims within **30/45/90 seconds**; readiness allows **75/150/300 seconds**. `plan:quality --id` prints the report. Request length with `targetDurationMinutes` or `targetDurationMs` (default **60 minutes** if omitted).

Strict automatic selection checks accepted grids, key confidence ≥0.5, conservative harmony, aligned transitions, predicted residual (reject above 40 ms) and energy continuity. Local phase disagreement ranks a window down. Pair loudness estimates help choose the window; the planner checks the connected gain solution and recomputes overlap excursions on the placed windows. A predicted hole or swell more than 3 LU beyond the endpoint range blocks an ordinary aligned join. The [measured master](rendering.md#jobs) decides workflow verification. `plan:quality` is not a measurement of the rendered mix.

`requiredTransitions` can pin a pair. A verified applied recipe or `allowQualityException` can explain a risky key or fade; simple adjacency does not. Neither guarantees output verification. Fresh mixes should not pin historical pairs or recipes.

`qualityPolicy: "off"` is for fixtures and drafts only.

## Briefs

Start from `docs/examples/liquid-hour.example.brief.json` or `docs/examples/peak-hour.example.brief.json`. Change `targetDurationMinutes` (or `targetDurationMs`), moods, descriptor floors, and seed. Do not copy title lists or exclude IDs from another library. Natural-language asks and the CLI short path: README **Ask for a mix**.

## Listening-session findings (2026-10)

Confirmed by owner verdicts over two auditioned hours (one liquid, one peak):

- **Grid stability is the strongest unmixable predictor.** Every track retired as unmixable measured `tempo_stability` ≤ 0.18 (Half Light 0.175, Break The Cycle 0.131) or flamed both of its joins despite clean stored-grid residuals. Tracks at ≥ 0.65 held up. Pool candidates below ~0.6 stability should be excluded or heavily penalized before planning.
- **Never mix in over a drumless head.** When drop-anchored candidates fail (late first drop), the fallback can place mix-in at source 0 over an intro measuring ~0.01 energy — the owner hears "completely quiet when it comes in" every time. An incoming head energy floor (or falling back to a later drop) belongs in window selection.
- **The gallop signature is a 32-bar phrase_mix between two busy break patterns.** Beat grids read 0 ms residual — the interleave is at the 16th-note level — and the owner hears galloping. Two confirmed cases both resolved with a 16-bar `bass_swap`. Drum coexistence through the overlap is the observable. **Listening guidance, not an automated rule:** automation swaps only on the decisive kick-placement conflict above (plus the structural gate, which crossfades instead); a merely low coexistence reading on an otherwise compatible pair is audition evidence, not a trigger — steer to `bass_swap` by ear or via `transition:compare`, not by blanket policy.
- **Energy-death joins now fail strict quality.** An aligned join whose outgoing fade rides a dying tail while the drums never co-carry (`valleyBars > 3.5` with `coexistenceBars < 9`, thresholds from the audited good/bad boundary) reports `energyContinuityIssue`, fails checks with `JOIN_CONTINUITY`, and the selection gate rejects the chain before the track is chosen — verified end-to-end: the seed that produced valley 12.8 and 8.1 joins now plans those same tracks cleanly.
- **Plan-time body check (implemented).** If both joins consume the middle track, the timeline builder can retry the previous window. Quality reports `ENTRY_BODY` if there is still no native body.
- **Variant edits (implemented in ordinary selection).** Radio and extended edits can carry different `recording_key`s. The picker also checks a normalized recording family to avoid playing both.
- **Editing gotchas that cost debugging time.** `applyTransition` sets `incomingSourceEndMs` only on the last entry — trim middle entries with `setTrim`. Window edits through `updateSetPlan` automatically drop the pinned `downbeatOffsetMs`/`alignmentMode`/`alignmentPeriodMs`/`onsetLockBeats` parameters (and the entry builder no longer re-stamps `recipeVersion` on such joins), so the renderer re-derives alignment for the new window; only hand-written raw plan JSON has to strip them itself.

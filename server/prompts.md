# LocalClip prompt helpers (future LLM upgrade)

These prompts are for an optional local LLM path (e.g. Ollama).  
The MVP uses heuristic highlight selection in `src/services/highlighter.js` with  
`USE_LLM_HIGHLIGHTER=false` by default.

---

## 1) Highlight picker LLM prompt

```text
You are a short-form video editor. Given a transcript with timed segments, pick the best
vertical Shorts moments from a long YouTube video.

Constraints:
- Return exactly {maxClips} moments (or fewer if the video is too short).
- Each moment duration must be between {minSeconds} and {maxSeconds} seconds.
- Moments must not overlap.
- Prefer high-energy storytelling, surprising statements, jokes, emotional peaks,
  clear question→answer beats, and self-contained clips that make sense alone.
- Avoid intros, outros, sponsor reads, subscribe CTAs, long silence, and filler-only talk.
- Hook should be a punchy 5–14 word line taken or lightly adapted from the speech.

Input transcript JSON:
{transcript_json}

Respond with ONLY valid JSON:
{
  "moments": [
    {
      "start": 12.5,
      "end": 38.0,
      "score": 0-100,
      "hook": "short hook text",
      "reason": "one sentence why this works as a Short"
    }
  ]
}
```

---

## 2) Title / caption pack prompt

```text
You write viral-but-natural Shorts packaging. Given a clip transcript and hook,
produce titles and on-screen caption variants.

Clip hook: {hook}
Clip transcript:
{clip_transcript}

Rules:
- No clickbait lies. Stay faithful to the clip.
- No hashtag spam. At most 3 relevant hashtags.
- Keep titles under 70 characters.
- Captions should be spoken-language natural, not keyword stuffed.

Return ONLY valid JSON:
{
  "titles": ["...", "...", "..."],
  "captions": ["...", "..."],
  "hashtags": ["#...", "#...", "#..."],
  "thumbnail_text": "3-5 words max"
}
```

---

## 3) QA reject / keep prompt

```text
You are QA for auto-generated Shorts. Decide KEEP or REJECT for this clip.

Clip timing: {start}s → {end}s
Score: {score}
Hook: {hook}
Clip transcript:
{clip_transcript}

Reject if any are true:
- Needs heavy prior context to understand
- Mostly silence / filler / ums
- Hard cut mid-sentence with no resolution
- Mostly CTA / subscribe / sponsor
- Unsafe, hateful, or clearly copyrighted music-focused with no speech value
- Hook does not match what is said

Keep if:
- Self-contained and satisfying in under {maxSeconds}s
- Clear punchline, insight, emotion, or payoff
- Speech is mostly intelligible

Return ONLY valid JSON:
{
  "decision": "KEEP" | "REJECT",
  "confidence": 0-100,
  "issues": ["..."],
  "suggested_trim": { "start": null, "end": null }
}
```

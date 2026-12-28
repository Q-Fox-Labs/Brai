## Legacy transcript helper

The remaining preparation and transformation guidance applies only after the user has chosen a transcript-based task.

## Personal Telegram profile

Run the supplied `fetch_transcript.py` command below through `terminal`. In a personal
profile the helper uses the installed read-only SDK. Skip the development setup.
Do not activate a virtual environment, install a package or run shell probes in this profile.

## Standalone development setup

Use `terminal` with the Python from a PM-prepared Hermes source checkout. The
`youtube` extra declares the helper's dependency; do not install packages into
Hermes with raw pip or project-discovering `uv run`.

From that checkout, first follow the isolated development-home setup in
[Package Management](https://hermes-agent.nousresearch.com/docs/reference/package-management#developer-workflow),
then prepare the extra and reactivate before running the helper:

```bash
source ./activate
python -c "import pm; pm.sync_venv(['youtube'], explicit=True)"
source ./activate
python -c "import youtube_transcript_api; print(youtube_transcript_api.__file__)"
```

On Windows, use `. .\activate.ps1` instead of `source ./activate`. If the terminal
runs on a different host or in a sandbox, use an explicitly isolated helper
environment there, not the agent's production environment. Run every command
below with the interpreter whose import check succeeded.

## Helper Script

Pass a single HTTPS video link on youtube.com, www.youtube.com, m.youtube.com or
youtu.be (watch, short, embed or live link), or the exact 11-character video ID.
Ask for the specific video if the user supplied a channel, a playlist without
a selected video or conflicting IDs. Do not guess or truncate an ID.
For a raw ID starting with a hyphen put all options before `--`, then pass the ID
as the last argument (for example `--timestamps -- -9-yY_7Mp00`).

```bash
# JSON output with metadata
python ${HERMESCUSTOM_ROOT}/skill-scripts/media/youtube-content/scripts/fetch_transcript.py "https://youtube.com/watch?v=VIDEO_ID"

# Plain text (good for piping into further processing)
python ${HERMESCUSTOM_ROOT}/skill-scripts/media/youtube-content/scripts/fetch_transcript.py "URL" --text-only

# With timestamps
python ${HERMESCUSTOM_ROOT}/skill-scripts/media/youtube-content/scripts/fetch_transcript.py "URL" --timestamps

# Specific language with fallback chain
python ${HERMESCUSTOM_ROOT}/skill-scripts/media/youtube-content/scripts/fetch_transcript.py "URL" --language tr,en
```

## Output Formats

After fetching the transcript, format it based on what the user asks for:

- **Chapters**: Group by topic shifts, output timestamped chapter list
- **Summary**: Concise 5-10 sentence overview of the entire video
- **Chapter summaries**: Chapters with a short paragraph summary for each
- **Thread**: Twitter/X thread format — numbered posts, each under 280 chars
- **Blog post**: Full article with title, sections, and key takeaways
- **Quotes**: Notable quotes with timestamps

### Example — Chapters Output

```
00:00 Introduction — host opens with the problem statement
03:45 Background — prior work and why existing solutions fall short
12:20 Core method — walkthrough of the proposed approach
24:10 Results — benchmark comparisons and key takeaways
31:55 Q&A — audience questions on scalability and next steps
```

## Workflow

1. **Fetch** the transcript through `terminal` with `--timestamps` and the requested language.
   Use JSON for verification. Use `--text-only` only if you already verified the source and language.
2. **Validate** the video ID, actual language and timestamps in the JSON result. Without
   `--language` the helper requests English. Empty or truncated output does not prove that
   captions are disabled. Check the available languages with `video_workflow.py info`.
   Use the selected subtitle file via `fetch --kind subs` if the terminal cut off the text.
3. **Chunk if needed**: if the transcript exceeds ~50K characters, split into overlapping chunks (~40K with 2K overlap) and summarize each chunk before merging.
4. **Transform** into the requested output format. If the user did not specify a format, default to a summary.
5. **Verify**: re-read the transformed output to check for coherence, correct timestamps, and completeness before presenting.

## Error Handling

- **Transcript disabled**: tell the user; suggest they check if subtitles are available on the video page.
- **Private/unavailable video**: relay the error and ask the user to verify the URL.
- **No matching language**: check the available languages. Follow the user's fallback order or ask which alternative to use. State which language you actually used.
- **Dependency missing**: in a personal profile, report that the installed helper is unavailable.
  In a standalone development checkout repeat PM preparation and reactivation above, then
  verify that the helper uses that Python. Do not repair the selected generation with pip.

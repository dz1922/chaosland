THROWAWAY spike. Contains private holdings in runs/, img/, *_out.json. Do not copy into any repo.
llm.py      claude CLI call (stream-json image block, --json-schema, no tools)
schemas.py  A (one-shot numbers), B (raw transcription), B2 (raw + legibility)
extract.py  VARIANTS MODELS TRIALS  (ONLY=regex on image name; PAR=concurrency) -> runs/
draft.py    raw -> draft snapshot cells; validate() deterministic rules
score.py    field accuracy vs ground-truth.json, expected flags, silent-error counts (-v per run)
resolve.py  ticker candidates, always needs_user_confirmation
chat.py     chat message -> guarded JSON Patch on a view -> apply -> revalidate
img/        downscaled (s40, s28) and cropped (last row cut) copies of the private screenshots

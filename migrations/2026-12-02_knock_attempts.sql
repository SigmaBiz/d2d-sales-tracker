-- 2026-12-02: repeat-knock tally.
--
-- A "no home" door is not done — it is a door to come back to. Relabelling it
-- (same label → same label) worked but was heavy and lost the fact that it was
-- the 3rd visit, not the 1st.
--
-- WHY TWO COLUMNS AND NOT A TABLE:
-- `attempt_count` + `last_knocked_at` answer the two questions asked in the
-- field — how many times, and how recently — in one row, so they are cheap to
-- read and sort. The individual in-between timestamps are NOT discarded: each
-- re-knock also writes a knock_history row, which already exists, is already
-- append-only, and is already rendered in the detail sheet. So the full trail
-- survives for the "what time of day does this door answer" analysis on the
-- roadmap, without a new table or a JSON blob.
--
-- `knocked_at` deliberately keeps its meaning: the FIRST knock. Analytics,
-- date windows and the trajectory stats all key off it, so repurposing it to
-- "most recent" would silently re-date months of history.
--
-- NOT the same as cycle_number, which is the lead-lifecycle cycle (reopen
-- after a soft archive). Overloading that would conflate "I knocked again"
-- with "this lead re-entered the pipeline".
--
-- PASTE IN SUPABASE SQL EDITOR.

ALTER TABLE knocks ADD COLUMN IF NOT EXISTS attempt_count INT NOT NULL DEFAULT 1;
ALTER TABLE knocks ADD COLUMN IF NOT EXISTS last_knocked_at TIMESTAMPTZ;

-- Existing rows: one attempt, and the first knock is also the most recent.
UPDATE knocks SET last_knocked_at = knocked_at WHERE last_knocked_at IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'knocks_attempt_count_chk') THEN
    ALTER TABLE knocks ADD CONSTRAINT knocks_attempt_count_chk
      CHECK (attempt_count >= 1);
  END IF;
END $$;

-- Finding doors worth another pass: most-attempted, least-recently-tried.
CREATE INDEX IF NOT EXISTS knocks_attempts_idx
  ON knocks (attempt_count DESC, last_knocked_at ASC);

-- Verify.
SELECT column_name, data_type, column_default
FROM information_schema.columns
WHERE table_name = 'knocks' AND column_name IN ('attempt_count', 'last_knocked_at');

SELECT attempt_count, COUNT(*) FROM knocks GROUP BY attempt_count ORDER BY attempt_count;

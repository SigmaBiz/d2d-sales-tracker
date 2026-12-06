-- 2026-12-05: on-demand roof takeoffs (squares, pitch, perimeter, hip, ridge).
--
-- A rep taps "Order roof takeoff" on a door; api/roof/takeoff runs the vendored
-- roof-takeoff engine against Google Solar (~10¢ per order) and stores the result
-- here. Never automatic: every row is an explicit order, which is why this table
-- doubles as the spend ledger (the API caps a team at 50 orders per rolling 24 h).
--
-- WHY ONE ROW PER ORDER (and not a column on knocks):
-- a re-run must not silently overwrite what an estimate was written from, and the
-- daily cap needs to count orders, not doors. The newest finished row per knock is
-- the one shown. `result` is the engine's full TakeoffResult (valley/eave/rake are
-- kept for later even though the app shows only the reliable subset today);
-- squares/pitch/grade are lifted into columns for reporting without JSON paths.
--
-- status: running → ok | no_building | error. A row stuck in `running` past 2 min
-- is treated as failed by the API (the function's hard limit is 60 s).
--
-- WRITES: service role only (the API). No INSERT/UPDATE policy for authenticated —
-- the Google key and the spend cap live server-side, so the client must not be
-- able to fabricate or edit a takeoff.
--
-- PASTE IN SUPABASE SQL EDITOR.

CREATE TABLE IF NOT EXISTS roof_takeoffs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  knock_id UUID REFERENCES knocks ON DELETE CASCADE NOT NULL,
  user_id UUID REFERENCES auth.users,          -- who ordered it
  team_id UUID REFERENCES teams,
  status TEXT NOT NULL DEFAULT 'running',
  grade TEXT,                                   -- GREEN | YELLOW | RED
  squares REAL,
  pitch TEXT,                                   -- e.g. '7/12'
  result JSONB,
  error TEXT,
  engine_version TEXT,
  imagery_date TEXT,                            -- YYYY-MM-DD of the Google imagery
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'roof_takeoffs_status_chk') THEN
    ALTER TABLE roof_takeoffs ADD CONSTRAINT roof_takeoffs_status_chk
      CHECK (status IN ('running', 'ok', 'no_building', 'error'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'roof_takeoffs_grade_chk') THEN
    ALTER TABLE roof_takeoffs ADD CONSTRAINT roof_takeoffs_grade_chk
      CHECK (grade IS NULL OR grade IN ('GREEN', 'YELLOW', 'RED'));
  END IF;
END $$;

-- Latest order for a door.
CREATE INDEX IF NOT EXISTS roof_takeoffs_knock_idx ON roof_takeoffs (knock_id, created_at DESC);
-- Daily cap: orders by team in the last 24 h.
CREATE INDEX IF NOT EXISTS roof_takeoffs_team_idx ON roof_takeoffs (team_id, created_at DESC);

ALTER TABLE roof_takeoffs ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'roof_takeoffs' AND policyname = 'roof_takeoffs_select'
  ) THEN
    -- Read: your own orders, or your team's if you own the team.
    CREATE POLICY roof_takeoffs_select ON roof_takeoffs
      FOR SELECT TO authenticated
      USING (
        user_id = auth.uid()
        OR team_id IN (SELECT id FROM teams WHERE owner_id = auth.uid())
      );
  END IF;
END $$;

-- Verify.
SELECT column_name, data_type FROM information_schema.columns
WHERE table_name = 'roof_takeoffs' ORDER BY ordinal_position;

SELECT policyname, cmd FROM pg_policies WHERE tablename = 'roof_takeoffs';

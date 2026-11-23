-- 2026-11-23: shingle type + the damage-observation dataset.
--
-- PART 2 IS THE IMPORTANT ONE. The app can show a physics-based susceptibility
-- INDEX today, but a real PROBABILITY ("this roof has an X% chance of damage")
-- cannot come from physics alone — it requires fitting the model against
-- inspections that actually happened. This table is that dataset.
--
-- Every inspection records the feature vector AND the outcome. Critically it
-- records NEGATIVES too (no_damage): a dataset of only damaged roofs can only
-- ever learn "damage is likely", which is worthless. Balance is what makes a
-- calibration possible.
--
-- PASTE IN SUPABASE SQL EDITOR.

-- ── 1. Shingle type on the knock ────────────────────────────────────────────
ALTER TABLE knocks ADD COLUMN IF NOT EXISTS shingle_type TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'knocks_shingle_type_chk') THEN
    ALTER TABLE knocks ADD CONSTRAINT knocks_shingle_type_chk CHECK (
      shingle_type IS NULL
      OR shingle_type IN ('3tab','architectural','class4','unknown')
    );
  END IF;
END $$;

-- ── 2. Damage observations — the calibration dataset ────────────────────────
CREATE TABLE IF NOT EXISTS damage_observations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  knock_id UUID REFERENCES knocks ON DELETE CASCADE NOT NULL,
  user_id UUID REFERENCES auth.users,
  team_id UUID REFERENCES teams,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Features as they were known AT OBSERVATION TIME. Snapshotted on purpose:
  -- if the model's coefficients change later, history must not silently
  -- rewrite itself, or the calibration set becomes circular.
  roof_age_years REAL,
  roof_age_is_estimate BOOLEAN,
  shingle_type TEXT,
  worst_hail_inches REAL,
  worst_hail_joules REAL,
  sub_severe_count INT,
  modelled_index INT,
  modelled_band TEXT,

  -- The outcome. This is the label the eventual fit trains against.
  damage_found BOOLEAN NOT NULL,
  notes TEXT,

  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS damage_obs_knock_idx ON damage_observations (knock_id);
CREATE INDEX IF NOT EXISTS damage_obs_observed_idx ON damage_observations (observed_at DESC);

ALTER TABLE damage_observations ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'damage_observations' AND policyname = 'obs_owner_select'
  ) THEN
    -- Read: your own rows, or your team's if you own the team.
    CREATE POLICY obs_owner_select ON damage_observations
      FOR SELECT TO authenticated
      USING (
        user_id = auth.uid()
        OR team_id IN (SELECT id FROM teams WHERE owner_id = auth.uid())
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'damage_observations' AND policyname = 'obs_owner_insert'
  ) THEN
    CREATE POLICY obs_owner_insert ON damage_observations
      FOR INSERT TO authenticated
      WITH CHECK (user_id = auth.uid());
  END IF;
END $$;

-- Verify.
SELECT column_name, data_type FROM information_schema.columns
WHERE table_name = 'knocks' AND column_name = 'shingle_type';

SELECT COUNT(*) AS observations_so_far FROM damage_observations;

-- Progress toward a calibrated probability (~200-300 with varied inputs needed,
-- and BOTH outcomes represented).
SELECT damage_found, COUNT(*) FROM damage_observations GROUP BY damage_found;

-- 2026-11-23: roof replacement year, for the damage-likelihood band.
--
-- WHY A SEPARATE COLUMN FROM year_built:
-- House age is a poor proxy for roof age — roofs get replaced, and in a hail
-- corridor they get replaced often. A 1975 house with a 2022 roof is a bad
-- lead, but house-age alone would score it "high" and waste a trip. The app
-- therefore prefers roof_replaced_year when known and only falls back to
-- year_built FLAGGED AS AN ESTIMATE, so the score never implies it knows the
-- roof age when it is inferring it.
--
-- Nullable on purpose: it is captured opportunistically at the door (the
-- homeowner mentions it, or it is obvious on sight), never required.
--
-- PASTE IN SUPABASE SQL EDITOR.

ALTER TABLE knocks ADD COLUMN IF NOT EXISTS roof_replaced_year SMALLINT;

-- Sanity bound: a 4-digit year, not in the future, not before asphalt shingles
-- were a thing. Catches a mis-typed "22" or "2202" at the door.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'knocks_roof_year_chk') THEN
    ALTER TABLE knocks ADD CONSTRAINT knocks_roof_year_chk CHECK (
      roof_replaced_year IS NULL
      OR (roof_replaced_year BETWEEN 1900 AND EXTRACT(YEAR FROM NOW())::INT + 1)
    );
  END IF;
END $$;

-- Verify.
SELECT column_name, data_type
FROM information_schema.columns
WHERE table_name = 'knocks' AND column_name = 'roof_replaced_year';

SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'knocks_roof_year_chk';

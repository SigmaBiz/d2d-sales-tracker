-- 2026-11-20: storms_for_point() — address → which storms hit it.
--
-- WHY THIS IS A FUNCTION AND NOT A CLIENT QUERY:
-- hailHistoryService did a bounding-box SELECT with no LIMIT and grouped on the
-- device. A 3-mile box is ~93 rows per storm date. That is fine at 3 processed
-- dates (~279 rows) but once the 18-month backfill lands (~82 dates) it becomes
-- ~7,600 rows, against PostgREST's ~1000-row default. It would have SILENTLY
-- TRUNCATED — dropping arbitrary storm dates, so the feature would look like it
-- worked while hiding the best date of loss. Grouping in Postgres removes the
-- failure mode by construction and ships ~80 rows to the phone instead of 7,600,
-- which also matters on field cell signal.
--
-- SECURITY INVOKER so the existing "Authenticated read" RLS on hail_grid still
-- applies — this function must not become a way around it.
--
-- PASTE IN SUPABASE SQL EDITOR.

CREATE OR REPLACE FUNCTION storms_for_point(
  p_lat    DOUBLE PRECISION,
  p_lng    DOUBLE PRECISION,
  p_radius DOUBLE PRECISION DEFAULT 3.0   -- miles
)
RETURNS TABLE (
  date            DATE,
  max_size_inches REAL,
  nearest_miles   DOUBLE PRECISION,
  hit_count       INTEGER
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH box AS (
    -- Cheap bounding-box prefilter so hail_grid_lat_lng_idx can be used.
    -- 69 mi per degree latitude; longitude degrees shrink by cos(lat).
    SELECT
      p_radius / 69.0                                             AS d_lat,
      p_radius / (69.0 * GREATEST(COS(RADIANS(p_lat)), 0.01))     AS d_lng
  ),
  candidates AS (
    SELECT
      g.date,
      g.size_inches,
      -- Haversine, miles. Earth radius 3958.8.
      2 * 3958.8 * ASIN(SQRT(
          POWER(SIN(RADIANS(g.latitude - p_lat) / 2), 2)
        + COS(RADIANS(p_lat)) * COS(RADIANS(g.latitude))
        * POWER(SIN(RADIANS(g.longitude - p_lng) / 2), 2)
      )) AS miles
    FROM hail_grid g, box
    WHERE g.latitude  BETWEEN p_lat - box.d_lat AND p_lat + box.d_lat
      AND g.longitude BETWEEN p_lng - box.d_lng AND p_lng + box.d_lng
  )
  SELECT
    c.date,
    MAX(c.size_inches)::REAL        AS max_size_inches,
    MIN(c.miles)                    AS nearest_miles,
    COUNT(*)::INTEGER               AS hit_count
  FROM candidates c
  WHERE c.miles <= p_radius          -- exact circle, not the box
  GROUP BY c.date
  ORDER BY c.date DESC;
$$;

GRANT EXECUTE ON FUNCTION storms_for_point(DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION)
  TO authenticated;

-- Verify: OKC centre, 3 miles. Should list one row per storm date that reached
-- within 3 mi, newest first, with no truncation.
SELECT * FROM storms_for_point(35.4676, -97.5164, 3.0);

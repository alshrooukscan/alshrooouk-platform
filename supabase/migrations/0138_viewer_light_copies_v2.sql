-- Light copies v2 (Mohamed Said, 18 Dec 2026: "the images lost a lot of
-- detail"): keep the scanner's recommended brightness/contrast, and record
-- which build recipe made the copy so older copies are rebuilt.
ALTER TABLE public.viewer_light_copies
  ADD COLUMN IF NOT EXISTS window_width double precision,
  ADD COLUMN IF NOT EXISTS window_level double precision,
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

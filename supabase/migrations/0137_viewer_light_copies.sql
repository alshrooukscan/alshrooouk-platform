-- Light copies of CBCT scans for opening in the online viewer on phones
-- (Mohamed Said, 16-18 Dec 2026). A phone cannot hold a full case in memory,
-- so the first phone open builds a copy at half resolution (about 8 times
-- smaller) and later opens reuse it. The original in Drive is never changed.
CREATE TABLE IF NOT EXISTS public.viewer_light_copies (
  source_file_id text PRIMARY KEY,
  light_file_id  text,
  status         text NOT NULL DEFAULT 'building' CHECK (status IN ('building','ready','failed')),
  error          text,
  size_bytes     bigint,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.viewer_light_copies ENABLE ROW LEVEL SECURITY;
-- No policies: only the server (service role) reads or writes it.

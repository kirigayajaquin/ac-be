CREATE TABLE IF NOT EXISTS public.model (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  photo text
);

CREATE TABLE IF NOT EXISTS public.video (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 180),
  model_id uuid NOT NULL REFERENCES public.model(id) ON DELETE RESTRICT,
  url_video text,
  url_thumbnail text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  views bigint NOT NULL DEFAULT 0 CHECK (views >= 0),
  released_at timestamptz,
  CHECK (status = 'draft' OR (
    nullif(btrim(url_video), '') IS NOT NULL
    AND nullif(btrim(url_thumbnail), '') IS NOT NULL
    AND released_at IS NOT NULL
  ))
);

CREATE TABLE IF NOT EXISTS public.daily_video_views (
  view_date date PRIMARY KEY,
  views bigint NOT NULL CHECK (views >= 0)
);

CREATE TABLE IF NOT EXISTS public.monthly_video_views (
  view_month date NOT NULL CHECK (extract(day FROM view_month) = 1),
  video_id uuid NOT NULL REFERENCES public.video(id) ON DELETE CASCADE,
  views bigint NOT NULL CHECK (views >= 0),
  PRIMARY KEY (view_month, video_id)
);

CREATE INDEX IF NOT EXISTS model_name_idx ON public.model (name, id);
CREATE INDEX IF NOT EXISTS video_model_idx ON public.video (model_id);
CREATE INDEX IF NOT EXISTS monthly_video_views_video_idx ON public.monthly_video_views (video_id);
CREATE INDEX IF NOT EXISTS video_recent_idx ON public.video (released_at DESC, id DESC)
  WHERE status = 'published';
CREATE INDEX IF NOT EXISTS video_popular_idx ON public.video (views DESC, released_at DESC, id DESC)
  WHERE status = 'published';

ALTER TABLE public.model ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.video ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_video_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monthly_video_views ENABLE ROW LEVEL SECURITY;

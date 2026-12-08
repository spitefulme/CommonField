-- Existing stickies may predate text and colour field heads. Initialize
-- missing metadata only; leave present heads and user content untouched.
INSERT INTO public.canvas_field_heads(board_id, target_kind, target_id, field_group, revision, logical_head)
SELECT s.board_id, 'sticky', s.id, f.name, 1, pg_catalog.gen_random_uuid()
FROM public.stickies AS s
CROSS JOIN (VALUES ('text'), ('colour')) AS f(name)
ON CONFLICT (board_id, target_kind, target_id, field_group) DO NOTHING;

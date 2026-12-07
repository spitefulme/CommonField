-- Older rows need explicit geometry lanes before accepting connector intent.
INSERT INTO public.canvas_field_heads(board_id, target_kind, target_id, field_group, revision, logical_head)
SELECT s.board_id, 'sticky', s.id, f.name, 1, pg_catalog.gen_random_uuid()
FROM public.stickies AS s
CROSS JOIN (VALUES ('position'), ('size'), ('lifecycle')) AS f(name)
ON CONFLICT (board_id, target_kind, target_id, field_group) DO NOTHING;

INSERT INTO public.canvas_field_heads(board_id, target_kind, target_id, field_group, revision, logical_head)
SELECT t.board_id, 'text', t.id, f.name, 1, pg_catalog.gen_random_uuid()
FROM public.canvas_text_objects AS t
CROSS JOIN (VALUES ('position'), ('size'), ('text'), ('lifecycle')) AS f(name)
WHERE t.is_live
ON CONFLICT (board_id, target_kind, target_id, field_group) DO NOTHING;

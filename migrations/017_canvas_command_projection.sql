BEGIN;

ALTER TABLE public.canvas_connectors
  ADD COLUMN start_anchor jsonb,
  ADD COLUMN end_anchor jsonb,
  ADD COLUMN appearance jsonb,
  ADD COLUMN route text,
  ADD COLUMN bends jsonb,
  ADD COLUMN z_order_key numeric,
  ADD COLUMN version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  ADD CONSTRAINT canvas_connector_render_shape CHECK (
    (appearance IS NULL AND route IS NULL AND bends IS NULL AND z_order_key IS NULL)
    OR (jsonb_typeof(appearance) = 'object' AND route IS NOT NULL AND route IN ('straight','elbow')
        AND bends IS NOT NULL AND jsonb_typeof(bends) = 'array' AND jsonb_array_length(bends) <= 8
        AND z_order_key IS NOT NULL AND z_order_key >= 0 AND trunc(z_order_key) = z_order_key
        AND (start_kind = 'free' OR start_anchor IS NOT NULL)
        AND (end_kind = 'free' OR end_anchor IS NOT NULL)));

ALTER TABLE public.canvas_operation_receipts ADD COLUMN outcome jsonb;

COMMIT;

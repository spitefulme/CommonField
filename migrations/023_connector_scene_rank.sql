-- Null retains the historical connector layer and its arbitrary-precision order.
ALTER TABLE public.canvas_connectors
  ADD COLUMN promoted_scene_rank numeric,
  ADD CONSTRAINT canvas_connector_promoted_scene_rank
    CHECK (promoted_scene_rank IS NULL OR
      (promoted_scene_rank >= 3 AND trunc(promoted_scene_rank) = promoted_scene_rank));

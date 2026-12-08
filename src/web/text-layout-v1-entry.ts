import { createVerifiedTextLayoutV1, interRegularSubsets } from "../board-content/text-layout-v1.js";

let engine: Promise<Awaited<ReturnType<typeof createVerifiedTextLayoutV1>>> | undefined;

export function loadTextLayoutV1() {
  if (engine !== undefined) return engine;
  engine = Promise.all(interRegularSubsets.map(async (name) => {
    const response = await fetch(`/text-layout/${name}.ttf`, { credentials: "same-origin" });
    if (!response.ok) throw new Error("text_layout_bundle_unavailable");
    return response.arrayBuffer();
  })).then(createVerifiedTextLayoutV1).catch((error: unknown) => {
    engine = undefined;
    throw error;
  });
  return engine;
}

export { fitsTextLayoutV1, projectMixedResizeV1 } from "../board-content/text-layout-v1.js";

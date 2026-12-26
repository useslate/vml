/** How a component's setting names a clip of the video for the component to play: `asset:<id>`, and nothing beside it. */
const ASSET = /^asset:([A-Za-z_][\w-]*)$/;

/** The asset `value`, a setting of a component, names. */
export function settingAsset(value: string): string | undefined {
  return ASSET.exec(value)?.[1];
}

type Layer = { component?: { assets?: readonly string[] | undefined } | undefined; children?: readonly Layer[] | undefined };

function named(value: unknown): string[] {
  if (typeof value === "string") return [settingAsset(value) ?? []].flat();
  return value && typeof value === "object" ? Object.values(value).flatMap(named) : [];
}

/** The assets a component's settings name, of those the edit has. A setting that says `asset:` and anything else is words. */
export function namedAssets(props: Record<string, unknown>, assets: { has(id: string): boolean }): string[] {
  return [...new Set(named(props))].filter((id) => assets.has(id));
}

/**
 * The assets the components among `layers` play themselves, at whatever depth of their settings they are named. A component
 * plays any part of one, at times no layer's clock says, so whoever brings footage for a picture brings all of these.
 */
export function componentAssets(layers: readonly Layer[]): Set<string> {
  return new Set(layers.flatMap(({ component, children }) => [...(component?.assets ?? []), ...componentAssets(children ?? [])]));
}

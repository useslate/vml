# Programmatic source patching

`applySourcePatches(graph, patches, options?)` is the supported way to edit VML source programmatically — the same API the visual editor's workspace uses for every write. It is synchronous, filesystem-free, and pure: it takes a loaded `ProjectGraph` and returns `PatchResult { files, diagnostics, injectedUids }`, where `files` maps each **changed** path to its full new text. The caller writes files to disk.

```ts
import { loadProject, applySourcePatches } from "@useslate/vml";

const graph = await loadProject(entry, host);
const result = applySourcePatches(graph, [
  { kind: "setAttribute", target: { uid: "u_3f9k2a" }, name: "opacity", value: { kind: "literal", value: 0.8 } },
  { kind: "setAttribute", target: { uid: "u_3f9k2a" }, name: "lut", value: { kind: "string", value: "./luts/warm.cube" } },
]);
for (const [path, text] of Object.entries(result.files)) await write(path, text);
```

## Patch kinds

Element-targeted patches take `target: { uid } | { sourceRange }`. Prefer `uid` — it survives recompiles and unrelated edits; `sourceRange` byte offsets are only valid against the exact source the graph was loaded from.

| Kind | Effect |
|---|---|
| `setAttribute` | Set (or remove, with `value: null`) one attribute |
| `setElementText` | Replace an element's text content |
| `removeElement` | Delete the element |
| `moveElement` | Move the element to `destinationOffset` (cannot batch with other same-file patches) |
| `replaceText` | Raw range replacement |
| `insertMarkup` | Insert markup into a sequence's `storyline`/`connected` slot; optional `beforeOperationId` for positional insertion |
| `setTransform` / `setTypography` | Replace the element's `<Transform>`/`<Typography>` child wholesale |
| `setKeyframes` | Replace the `<Animate property=...>` block for one property |

## Plan-aware timeline edits

`lowerTimelinePatch(graph, plan, patch)` lowers semantic timeline edits — `trimItem`, `splitItem`, `cutRangeInItem`, `moveItem`, `deleteItem` (by `sequenceId` + `operationId`; trim, split, and move use frames in the compiled plan's profile, while cuts use an exact rational-time `range`) — into primitive patches for `applySourcePatches`. Storyline moves follow the magnetic-spine midpoint rule.

Transcript cuts are ordinary `<Clip segment="...">` items. A childless `<Transcript ref={...} />` is shorthand for all segments in transcript order. The first structural edit inside shorthand materializes it with one deterministic `replaceText` on the `<Transcript>` element:

```tsx
<Clip ref="talking-head" segment="hook" uid="ln_hook" />
<Clip ref="talking-head" segment="payoff" uid="ln_payoff" />
```

An authored clip owns its identity: it never inherits `uid` from a referenced transcript segment. After materialization, trims write `range=`, splits keep `segment=` provenance on both sides while dropping the right-hand `uid`, deletes remove connected items anchored to the deleted hook, and `cutRangeInItem` removes an interior span as left/right clips. Sourceless shorthand can compile for previews, but structural edits throw until the transcript is bound to an asset with `transcript=`.

## uid injection

Pass `{ injectUids: true }` and any patched element lacking a `uid` (and lacking a derivable `ln_*` fallback) gets one injected as its first attribute in the same write, reported in `injectedUids`. Generation is deterministic and collision-checked against the whole graph.

## Failure semantics

Nothing is silent: unknown targets (`VML_PATCH_TARGET`), overlapping same-file edits, and invalid batches surface as error diagnostics on the result, and the offending edit is dropped from `files`.

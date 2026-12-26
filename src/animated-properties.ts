import { cmp, mul, parseDuration, rational, sub, toNumber } from './rational.js';
import { itemFrames, keyframePlacements, operationAnimationContext } from './visual-style.js';
import type { AnimationIntent, Keyframe, PlanOperation, Rational, VideoProfile } from './types.js';

/** Resolve the playhead and key times on the track's own clock, shared by editing and inspection. */
export function animationEditContext(operation: PlanOperation, frame: number, profile: VideoProfile, animation?: AnimationIntent, sequenceDuration?: Rational) {
  const elapsed = sub(rational(frame * profile.frameRate.den, profile.frameRate.num), operation.start);
  // An item cut from between two frames is edited in every frame its keys are shown in: there the playhead is at its edge.
  const { first, last } = itemFrames(operation, profile), inRange = Math.round(frame) >= first && Math.round(frame) <= last;
  const local = cmp(elapsed, rational(0)) < 0 ? rational(0) : cmp(elapsed, operation.duration) > 0 ? operation.duration : elapsed;
  const timing = operationAnimationContext(operation, local, profile, sequenceDuration);
  const domain = animation?.domain ?? 'local';
  const at = timing.context[domain];
  const domainDuration = domain === 'source' ? timing.context.sourceDuration : domain === 'sequence' ? timing.context.sequenceDuration : timing.duration;
  function keyTime(key: Keyframe): Rational {
    if (key.at === 'start') return rational(0);
    if (key.at === 'end') {
      if (!domainDuration) throw new Error('Keyframe end requires its animation domain duration.');
      return domainDuration;
    }
    return typeof key.at === 'string' ? parseDuration(key.at, profile) : key.at;
  }
  /** How far from the playhead a key of this frame plays, or undefined for one of another frame. A held frame of the footage shows its key throughout. */
  function framesAway(key: Keyframe): number | undefined {
    if (at === undefined) return undefined;
    if (cmp(keyTime(key), at) === 0) return 0;
    const away = keyframePlacements(operation, { domain }, key, profile, sequenceDuration)
      .filter((placed) => placed.frame === Math.round(frame)).map(({ time }) => Math.abs(toNumber(mul(time, profile.frameRate)) - frame));
    return away.length > 0 ? Math.min(...away) : undefined;
  }
  const matchesCurrentKey = (key: Keyframe) => framesAway(key) !== undefined;
  /** The key an edit at the playhead changes: the closest of those in its frame, which sped-up footage can have several of. */
  const currentKey = (keys: readonly Keyframe[] = []) => keys.filter(matchesCurrentKey).reduce<Keyframe | undefined>((closest, key) => (closest && (framesAway(closest) ?? 0) <= (framesAway(key) ?? 0) ? closest : key), undefined);
  return { timing, at, inRange, keyTime, matchesCurrentKey, currentKey };
}

export type AnimatableProperty = 'transform.x' | 'transform.y' | 'transform.scale' | 'transform.rotation' | 'opacity';

export function rotationField(operation: PlanOperation) {
  return operation.transform?.rotationZ !== undefined || operation.animations?.some((animation) => animation.property === 'transform.rotationZ')
    ? 'rotationZ' : 'rotation';
}

/** The intents a playhead edit writes, shared by transient preview and persistence. */
export function editAnimatedProperties(
  operation: PlanOperation,
  frame: number,
  profile: VideoProfile,
  values: Partial<Record<AnimatableProperty, number>>,
  sequenceDuration?: Rational
) {
  const transform = { ...(operation.transform ?? {}) };
  const animations: AnimationIntent[] = [];
  for (const field of ['x', 'y', 'scale', 'rotation', 'opacity'] as const) {
    const inputProperty = field === 'opacity' ? field : `transform.${field}` as const;
    const value = values[inputProperty];
    const targetField = field === 'rotation' ? rotationField(operation) : field;
    const property = targetField === 'opacity' ? targetField : `transform.${targetField}` as const;
    if (value === undefined) continue;
    const animation = operation.animations?.find((candidate) => candidate.property === property);
    if (animation) {
      const { at, keyTime, currentKey } = animationEditContext(operation, frame, profile, animation, sequenceDuration);
      if (at === undefined) throw new Error('Cannot edit a source-domain animation without a source time map.');
      const existing = currentKey(animation.keys);
      // A matched key keeps its own `at`: a symbolic start/end must keep following the clip's edges.
      const next: Keyframe = existing ? { ...existing, value } : { at, value, easing: 'easeInOut' };
      const keys = [...animation.keys.filter((key) => key !== existing), next].sort((a, b) => cmp(keyTime(a), keyTime(b)));
      animations.push({ ...animation, keys });
    } else if (targetField !== 'opacity') {
      transform[targetField] = value;
    }
  }
  return {
    transform,
    animations,
    ...(values.opacity !== undefined && !animations.some((animation) => animation.property === 'opacity') ? { opacity: values.opacity } : {})
  };
}

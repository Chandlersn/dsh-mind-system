import { ClisSession, CLIS_SERVICE_NAMES, resolveClisServices } from '@causal-layers/meta-framework';

export const CAUSAL_CLASSIFIER_SERVICE = CLIS_SERVICE_NAMES.classifier;
export const CLASSIFIER_METHOD = 'classify';

export const UNAVAILABLE_KINDS = {
  available: 'available',
  absent: 'absent',
  malformed: 'malformed',
  lookupFailed: 'lookup-failed',
};

// Capture the original lookup before the library turns lookup failures into missing services.
function resolveServices(ctx) {
  let raw;
  let lookupError;
  const services = resolveClisServices({
    get(name) {
      if (name !== CAUSAL_CLASSIFIER_SERVICE) return ctx?.get?.(name);
      try {
        raw = ctx.get(name);
        return raw;
      } catch (error) {
        lookupError = error instanceof Error ? error.message : String(error);
        return undefined;
      }
    },
  });
  let classifier;
  if (services.classifier !== undefined) {
    classifier = { available: true, kind: UNAVAILABLE_KINDS.available, reason: undefined };
  } else if (lookupError !== undefined) {
    classifier = { available: false, kind: UNAVAILABLE_KINDS.lookupFailed, reason: lookupError };
  } else if (raw == null) {
    classifier = { available: false, kind: UNAVAILABLE_KINDS.absent, reason: undefined };
  } else {
    classifier = { available: false, kind: UNAVAILABLE_KINDS.malformed, reason: `CLIS 分类服务不符合 ${CLASSIFIER_METHOD}() 接口。` };
  }
  return { services, classifier };
}

export function pickClassifier(ctx) {
  return resolveServices(ctx).services.classifier;
}

export function probeClassifier(ctx) {
  return resolveServices(ctx).classifier;
}

export function resolveSession(ctx) {
  const { services, classifier } = resolveServices(ctx);
  return { session: new ClisSession(services), unavailableReason: classifier.reason };
}

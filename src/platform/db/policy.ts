/** An entity class. */
export type EntityClass<E extends object = object> = new () => E;

/** How the audit trail and the logs treat a column's value. */
export type Sensitivity = 'secret' | 'personal';

const columns = new Map<object, Map<string, Sensitivity>>();
const unlogged = new Map<object, Set<string>>();
const notAudited = new Map<object, string>();

function mark(kind: Sensitivity): PropertyDecorator {
  return (prototype, property) => {
    const marks = columns.get(prototype) ?? new Map<string, Sensitivity>();
    columns.set(prototype, marks.set(String(property), kind));
  };
}

/** A password, hash, token or key. The audit trail only records that it changed, never the value. */
export const Secret = (): PropertyDecorator => mark('secret');

/** Data about a person. Masked in the audit trail, and included in privacy exports. */
export const Personal = (): PropertyDecorator => mark('personal');

/** For a column that changes all the time and says nothing, such as the time of the last sign-in. */
export const Unlogged = (): PropertyDecorator => (prototype, property) => {
  unlogged.set(prototype, (unlogged.get(prototype) ?? new Set()).add(String(property)));
};

/** For technical tables that hold no business records. Say why. */
export const NotAudited =
  (reason: string): ClassDecorator =>
  (target) => {
    notAudited.set(target, reason);
  };

/** The class and its parents, so inherited columns keep their marks. */
function* family(entity: EntityClass): Generator<object> {
  let prototype = entity.prototype as object | null;
  while (prototype) {
    yield prototype;
    prototype = Object.getPrototypeOf(prototype) as object | null;
  }
}

export function sensitivityOf(entity: EntityClass, property: string): Sensitivity | undefined {
  for (const prototype of family(entity)) {
    const kind = columns.get(prototype)?.get(property);
    if (kind) return kind;
  }
  return undefined;
}

export function isUnlogged(entity: EntityClass, property: string): boolean {
  for (const prototype of family(entity)) if (unlogged.get(prototype)?.has(property)) return true;
  return false;
}

export const notAuditedReason = (entity: EntityClass): string | undefined => notAudited.get(entity);

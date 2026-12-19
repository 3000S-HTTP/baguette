/** Tiny JSON-schema builder + validator for tool arguments (no external dependency). */

export type JsonSchema = Record<string, unknown>;

export const S = {
  str(description: string, opts: { enum?: string[]; minLength?: number; maxLength?: number; default?: string } = {}): JsonSchema {
    return { type: 'string', description, ...opts };
  },
  int(description: string, opts: { minimum?: number; maximum?: number; default?: number } = {}): JsonSchema {
    return { type: 'integer', description, ...opts };
  },
  num(description: string, opts: { minimum?: number; maximum?: number; default?: number } = {}): JsonSchema {
    return { type: 'number', description, ...opts };
  },
  bool(description: string, opts: { default?: boolean } = {}): JsonSchema {
    return { type: 'boolean', description, ...opts };
  },
  arr(description: string, items: JsonSchema, opts: { minItems?: number; maxItems?: number } = {}): JsonSchema {
    return { type: 'array', description, items, ...opts };
  },
  obj(description: string, properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
    return { type: 'object', description, properties, required, additionalProperties: false };
  },
};

export function objectSchema(properties: Record<string, JsonSchema>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties, required, additionalProperties: false };
}

function typeMatches(expected: unknown, value: unknown): boolean {
  if (Array.isArray(expected)) return expected.some((t) => typeMatches(t, value));
  switch (expected) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'null':
      return value === null;
    default:
      return true;
  }
}

/** Validates a value against the supported JSON-schema subset. Returns a list of human-readable problems. */
export function validateAgainstSchema(schema: JsonSchema, value: unknown, path = 'arguments'): string[] {
  const errors: string[] = [];
  if (!schema || typeof schema !== 'object') return errors;
  if (typeof schema.type === 'string' || Array.isArray(schema.type)) {
    if (!typeMatches(schema.type, value)) {
      errors.push(`${path} must be ${Array.isArray(schema.type) ? schema.type.join(' or ') : schema.type}.`);
      return errors;
    }
  }
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.includes(value as never)) {
      errors.push(`${path} must be one of: ${schema.enum.map((v) => String(v)).join(', ')}.`);
    }
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path} must be at least ${schema.minLength} character(s).`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path} must be at most ${schema.maxLength} characters (got ${value.length}).`);
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path} must be >= ${schema.minimum}.`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${path} must be <= ${schema.maximum}.`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${path} must have at least ${schema.minItems} item(s).`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${path} must have at most ${schema.maxItems} item(s).`);
    if (schema.items && typeof schema.items === 'object') {
      const max = Math.min(value.length, 20);
      for (let i = 0; i < max; i++) errors.push(...validateAgainstSchema(schema.items as JsonSchema, value[i], `${path}[${i}]`));
      if (value.length > max) {
        // Validate the rest only for type errors cheaply (bounded).
        for (let i = max; i < Math.min(value.length, 200); i++) {
          const sub = validateAgainstSchema(schema.items as JsonSchema, value[i], `${path}[${i}]`);
          errors.push(...sub.slice(0, 1));
          if (errors.length > 12) break;
        }
      }
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties && typeof schema.properties === 'object' ? schema.properties : {}) as Record<string, JsonSchema>;
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    for (const key of required) {
      if (obj[key] === undefined || obj[key] === null) errors.push(`${path}.${key} is required.`);
    }
    for (const [key, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      if (props[key]) {
        if (v === null) {
          // Allow null only when the property schema explicitly permits it.
          const t = props[key]!.type;
          if (t !== 'null' && !(Array.isArray(t) && t.includes('null'))) errors.push(`${path}.${key} must not be null.`);
          continue;
        }
        errors.push(...validateAgainstSchema(props[key]!, v, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key} is not a recognized argument.`);
      }
      if (errors.length > 14) break;
    }
  }
  return errors;
}

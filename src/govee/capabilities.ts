import type { Capability, CapabilityState, ControlCapability, EnumOption, IntegerRange, StructField } from './types.js';

/**
 * Builds and checks control values from a device's own capability list (docs/ADR.md, ADR-2).
 * Govee "Control You Device": the control value is "defined in '/router/api/v1/user/devices',
 * see the parameters".
 */

export class CapabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CapabilityError';
  }
}

export function findCapability(capabilities: readonly Capability[], instance: string): Capability | undefined {
  return capabilities.find((c) => c.instance === instance);
}

function checkInteger(label: string, value: unknown, range: IntegerRange): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new CapabilityError(`${label}: expected an integer, got ${JSON.stringify(value)}`);
  }
  if (value < range.min || value > range.max) {
    throw new CapabilityError(`${label}: ${value} is outside ${range.min}..${range.max}`);
  }
  return value;
}

function checkEnum(label: string, value: unknown, options: readonly EnumOption[]): unknown {
  const match = options.find((o) => o.value !== undefined && JSON.stringify(o.value) === JSON.stringify(value));
  if (!match) {
    throw new CapabilityError(`${label}: ${JSON.stringify(value)} is not one of the listed options`);
  }
  return match.value;
}

/** True when the options are groups keyed by another field's option name (see EnumOption). */
function isGrouped(options: readonly EnumOption[]): boolean {
  return options.some((o) => o.options !== undefined || o.defaultValue !== undefined);
}

/** Names of the options currently selected in the struct's other plain ENUM fields. */
function selectedNames(fields: readonly StructField[], input: Record<string, unknown>, except: string): Set<string> {
  const names = new Set<string>();
  for (const f of fields) {
    if (f.fieldName === except || f.dataType !== 'ENUM' || !f.options || isGrouped(f.options)) {
      continue;
    }
    const chosen = f.options.find((o) => JSON.stringify(o.value) === JSON.stringify(input[f.fieldName]));
    if (chosen?.name !== undefined) {
      names.add(chosen.name);
    }
  }
  return names;
}

function checkField(label: string, field: StructField, value: unknown, fields: readonly StructField[],
  input: Record<string, unknown>): unknown {
  if (field.dataType === 'INTEGER' && field.range) {
    return checkInteger(label, value, field.range);
  }
  if (field.dataType === 'ENUM' && field.options) {
    if (!isGrouped(field.options)) {
      return checkEnum(label, value, field.options);
    }
    const names = selectedNames(fields, input, field.fieldName);
    const group = field.options.find((o) => o.name !== undefined && names.has(o.name));
    if (!group) {
      throw new CapabilityError(`${label}: no value group matches the selected ${[...names].join(', ') || 'mode'}`);
    }
    if (group.options) {
      return checkEnum(`${label} (${group.name})`, value, group.options);
    }
    if (JSON.stringify(group.defaultValue) !== JSON.stringify(value)) {
      throw new CapabilityError(`${label} (${group.name}): only ${JSON.stringify(group.defaultValue)} is allowed`);
    }
    return group.defaultValue;
  }
  return value;
}

/**
 * Returns the `capability` object for POST /device/control after checking `value` against
 * the capability's parameters: an INTEGER must be inside its range, an ENUM must be one of
 * its option values, and a STRUCT must carry every field marked `required` (fields that are
 * not listed are rejected). Out-of-range values are rejected, not clamped: deciding what a
 * HomeKit value becomes is the caller's job.
 */
export function buildControl(capability: Capability, value: unknown): ControlCapability {
  const label = `${capability.type}/${capability.instance}`;
  const params = capability.parameters;
  if (!params) {
    throw new CapabilityError(`${label}: the capability lists no parameters`);
  }
  if (params.dataType === 'INTEGER' && 'range' in params) {
    return { type: capability.type, instance: capability.instance, value: checkInteger(label, value, params.range) };
  }
  if (params.dataType === 'ENUM' && 'options' in params) {
    return { type: capability.type, instance: capability.instance, value: checkEnum(label, value, params.options) };
  }
  if (params.dataType === 'STRUCT' && 'fields' in params) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new CapabilityError(`${label}: expected an object`);
    }
    const input = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(input)) {
      if (!params.fields.some((f) => f.fieldName === key)) {
        throw new CapabilityError(`${label}: field "${key}" is not listed for this device`);
      }
    }
    for (const field of params.fields) {
      if (input[field.fieldName] === undefined) {
        if (field.required) {
          throw new CapabilityError(`${label}: required field "${field.fieldName}" is missing`);
        }
        continue;
      }
      out[field.fieldName] = checkField(`${label}.${field.fieldName}`, field, input[field.fieldName], params.fields, input);
    }
    return { type: capability.type, instance: capability.instance, value: out };
  }
  throw new CapabilityError(`${label}: unsupported dataType ${params.dataType}`);
}

/**
 * Reads POST /device/state capabilities into instance -> value. Govee "Get Device State":
 * an empty value means the instance "does not support query"; such entries are left out.
 */
export function stateValues(states: readonly CapabilityState[]): Map<string, unknown> {
  const values = new Map<string, unknown>();
  for (const s of states) {
    const v = s.state?.value;
    if (v === '' || v === undefined || v === null) {
      continue;
    }
    values.set(s.instance, v);
  }
  return values;
}

/**
 * Govee "Get Device State": when `online` is false, "the status data queried is historical
 * data and has no reference significance". Returns undefined when the device reports no
 * `online` capability.
 */
export function isOnline(states: readonly CapabilityState[]): boolean | undefined {
  const online = states.find((s) => s.type === 'devices.capabilities.online');
  return typeof online?.state?.value === 'boolean' ? online.state.value : undefined;
}

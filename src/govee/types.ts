/**
 * Shapes of the Govee Developer Platform API, as documented on developer.govee.com
 * ("Get You Devices", "Control You Device", "Get Device State", "Get Dynamic Scene")
 * and as measured against our devices on 2026-11-27 (test/fixtures).
 */

/**
 * An ENUM option. In a STRUCT, an option may instead group the values allowed when another
 * field has the option of the same `name` selected: `options` lists them, or `defaultValue`
 * gives the only one (Govee "Control You Device", work_mode example; our H7140, 2026-11-27).
 */
export interface EnumOption {
  name?: string;
  value?: unknown;
  options?: EnumOption[];
  defaultValue?: unknown;
}

export interface IntegerRange {
  min: number;
  max: number;
  precision?: number;
}

export interface EnumParameters {
  dataType: 'ENUM';
  options: EnumOption[];
}

export interface IntegerParameters {
  dataType: 'INTEGER';
  unit?: string;
  range: IntegerRange;
}

export interface StructField {
  fieldName: string;
  dataType: string;
  required?: boolean;
  options?: EnumOption[];
  range?: IntegerRange;
  unit?: string;
}

export interface StructParameters {
  dataType: 'STRUCT';
  fields: StructField[];
}

export type CapabilityParameters = EnumParameters | IntegerParameters | StructParameters | { dataType: string };

/** One entry of a device's `capabilities` array in GET /router/api/v1/user/devices. */
export interface Capability {
  type: string;
  instance: string;
  parameters?: CapabilityParameters;
}

/** One device in GET /router/api/v1/user/devices. */
export interface GoveeDevice {
  sku: string;
  device: string;
  deviceName?: string;
  type?: string;
  capabilities: Capability[];
}

/** One entry of `payload.capabilities` in POST /router/api/v1/device/state. */
export interface CapabilityState {
  type: string;
  instance: string;
  state: { value: unknown };
}

/** The capability sent in POST /router/api/v1/device/control. */
export interface ControlCapability {
  type: string;
  instance: string;
  value: unknown;
}

/** Identifies a device in every per-device request. */
export interface DeviceRef {
  sku: string;
  device: string;
}

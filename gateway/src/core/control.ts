import { limits, type LimitKey } from '@iqra/contracts/limits';
import type { AccountState, LedgerError, Plan } from './types';

export const controlCacheMs = 60_000;
export type LimitValue = boolean | number | readonly number[];
type SwitchKey = {
  [K in LimitKey]: (typeof limits)[K]['type'] extends 'boolean' ? K : never;
}[LimitKey];
type PlanLimits = Partial<Record<LimitKey, LimitValue>>;

// Previously published signed snapshots can still contain these dormant keys.
const retiredReadingKeys = new Set([
  'readingSync.pageSettleMs',
  'readingSync.annotationUndoMs',
  'readingSync.activePollSec',
  'readingSync.idlePollSec',
  'readingSync.checkpointHourUtc',
  'readingSync.checkpointIntervalDays',
  'readingSync.checkpointMaxBytes',
  'readingSync.jitterMinutes',
  'readingSync.maxBatchOps',
  'readingSync.maxBatchBytes',
  'readingSync.journalDays',
  'readingSync.retryMaxSec',
  'readingSync.appendOpsPerMinute',
  'readingSync.appendOpsPerDay',
]);

export function withoutRetiredReadingLimits(plans: ControlSnapshot['limits']): ControlSnapshot['limits'] {
  return Object.fromEntries(Object.entries(plans).map(([plan, settings]) => [
    plan, Object.fromEntries(Object.entries(settings ?? {}).filter(([key]) => !retiredReadingKeys.has(key))),
  ]));
}
const configurablePlanKeys = (Object.keys(limits) as LimitKey[]).filter(key => limits[key].type !== 'boolean');
const legacyPlans = new Set(['free', 'subscriber']);
export const maxDynamicPlans = 16;
const validDynamicCode = (code: string) => /^[a-z][a-z0-9_]{1,39}$/.test(code)
  && !['all', 'constructor', 'prototype', 'tostring', 'valueof', 'hasownproperty', 'isprototypeof',
    'propertyisenumerable', 'tolocalestring'].includes(code);
const fullDynamicLimits = (value: PlanLimits) => configurablePlanKeys.every(key => key.startsWith('usage.overage.') || key.startsWith('sync.live.') || Object.hasOwn(value, key));

export type ControlPatch = {
  controlRevision?: number;
  planCatalog?: true;
  switches?: Partial<Record<SwitchKey, boolean>>;
  limits?: Partial<Record<string, PlanLimits>>;
};

export type ControlSnapshot = Required<Pick<ControlPatch, 'limits' | 'switches'>> & Pick<ControlPatch, 'planCatalog'>;
export const defaultControl: ControlSnapshot = { switches: {}, limits: {} };

export function parseControlPatch(value: unknown): ControlPatch | null {
  if (!isRecord(value) || Object.keys(value).some(key => key !== 'reason' && key !== 'limits' && key !== 'switches' && key !== 'controlRevision' && key !== 'planCatalog')
    || typeof value.reason !== 'string' || !value.reason.trim() || value.reason.length > 2000) return null;

  const patch: ControlPatch = {};
  if (value.controlRevision !== undefined) {
    if (typeof value.controlRevision !== 'number' || !Number.isSafeInteger(value.controlRevision)
      || value.controlRevision < 1) return null;
    patch.controlRevision = value.controlRevision;
  }
  if (value.planCatalog !== undefined) {
    if (value.planCatalog !== true || !patch.controlRevision || !isRecord(value.limits)) return null;
    patch.planCatalog = true;
  }
  if (value.switches !== undefined) {
    if (!isRecord(value.switches)) return null;
    const switches: NonNullable<ControlPatch['switches']> = {};
    for (const [key, enabled] of Object.entries(value.switches)) {
      if (!isLimitKey(key) || limits[key].type !== 'boolean' || typeof enabled !== 'boolean') return null;
      switches[key as SwitchKey] = enabled;
    }
    patch.switches = switches;
  }
  if (value.limits !== undefined) {
    if (!isRecord(value.limits)) return null;
    const plans: NonNullable<ControlPatch['limits']> = {};
    const entriesByPlan = Object.entries(value.limits);
    if (entriesByPlan.length > maxDynamicPlans + legacyPlans.size) return null;
    for (const [plan, entries] of entriesByPlan) {
      const dynamic = !legacyPlans.has(plan);
      if ((dynamic && (!patch.planCatalog || !validDynamicCode(plan))) || !isRecord(entries)) return null;
      const overrides: PlanLimits = {};
      for (const [key, setting] of Object.entries(entries)) {
        if (patch.controlRevision && retiredReadingKeys.has(key) && typeof setting === 'number' && Number.isSafeInteger(setting)) {
          (overrides as Record<string, LimitValue>)[key] = setting;
          continue;
        }
        if (!isLimitKey(key) || !isLimitValue(key, setting) || (dynamic && (limits[key].type === 'boolean'
          || Array.isArray(setting) && (setting.length === 0 || setting.some((item, i) => i > 0 && item <= setting[i - 1]))))) return null;
        overrides[key] = setting;
      }
      if (dynamic && (!fullDynamicLimits(overrides)
        || Number(overrides['governor.deferAt']) > Number(overrides['governor.essentialAt']))) return null;
      plans[plan] = overrides;
    }
    patch.limits = plans;
  }
  return patch;
}

export function resolveLimit(key: LimitKey, plan: Plan, control: ControlSnapshot, override?: unknown): LimitValue {
  if (limits[key].type === 'boolean' && control.switches[key as SwitchKey] === false) return false;
  if (isLimitValue(key, override)) return override;
  const configured = control.limits[plan]?.[key] ?? limits[key].defaults[plan];
  // Existing custom plan snapshots predate live sync. Require explicit socket entitlement.
  return configured ?? (key.startsWith('sync.live.') ? limits[key].defaults.free : configured);
}

export function featureError(
  account: { state: AccountState; until: number | null; reason: string | null; plan: Plan },
  feature: SwitchKey | undefined,
  control: ControlSnapshot,
  now: number,
  override?: unknown,
): LedgerError | undefined {
  if (account.state === 'blocked' || (account.state === 'suspended' && (account.until === null || account.until > now))) {
    return { code: 'account_suspended', until: account.until, reasonCode: account.reason ?? account.state };
  }
  if (feature && resolveLimit(feature, account.plan, control, override) === false) {
    return { code: 'feature_disabled', retryAfterSec: controlCacheMs / 1000 };
  }
}

export type { SwitchKey };

export function isLimitKey(key: string): key is LimitKey {
  return Object.hasOwn(limits, key);
}

export function isLimitValue(key: LimitKey, value: unknown): value is LimitValue {
  const definition = limits[key];
  switch (definition.type) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer[]':
      return Array.isArray(value)
        && value.every(entry => Number.isInteger(entry) && entry >= definition.min && entry <= definition.max);
    case 'integer':
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && value >= definition.min && value <= definition.max
        && (definition.type === 'number' || Number.isInteger(value));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

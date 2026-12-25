import { THOUGHT_LEVEL_ORDER } from "../../shared/constants.js";
import type {
  AcpBaseModelOption,
  AcpModelInfo,
  CatalogModelEntry,
  CatalogVariantEntry,
  ThoughtLevel,
} from "../../shared/types.js";

const THOUGHT_SET = new Set<string>(THOUGHT_LEVEL_ORDER);

const LEVEL_RANK = new Map<string, number>(THOUGHT_LEVEL_ORDER.map((level, index) => [level, index]));

const LABEL_TO_LEVEL: Record<string, ThoughtLevel> = {
  none: "none",
  off: "none",
  minimal: "minimal",
  min: "minimal",
  low: "low",
  medium: "medium",
  med: "medium",
  high: "high",
  xhigh: "xhigh",
  extra: "xhigh",
  "extra high": "xhigh",
  max: "max",
};

export function isThoughtLevel(value: string): value is ThoughtLevel {
  return THOUGHT_SET.has(value);
}

export function inferModelFamily(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.startsWith("gemini")) return "gemini";
  if (lower.startsWith("claude")) return "claude";
  if (lower.startsWith("gpt") || lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("o4")) {
    return "gpt";
  }
  return "other";
}

function stripTrailingLevelFromName(name: string, level: ThoughtLevel): string {
  const match = /^(.*?)\s*\(([^)]+)\)\s*$/.exec(name);
  if (!match) return name.trim();
  const paren = match[2]!.trim().toLowerCase();
  if (LABEL_TO_LEVEL[paren] === level) {
    return match[1]!.trim() || name.trim();
  }
  return name.trim();
}

function extractLevelFromSuffix(
  modelId: string,
  label?: string,
): { baseId: string; level: ThoughtLevel; baseName: string } | undefined {
  const dash = modelId.lastIndexOf("-");
  if (dash <= 0) return undefined;
  const suffix = modelId.slice(dash + 1).toLowerCase();
  if (!isThoughtLevel(suffix)) return undefined;
  const baseId = modelId.slice(0, dash);
  const baseName = label ? stripTrailingLevelFromName(label, suffix) : baseId;
  return { baseId, level: suffix, baseName };
}

function sortVariants(variants: CatalogVariantEntry[]): CatalogVariantEntry[] {
  return [...variants].sort((a, b) => (LEVEL_RANK.get(a.id) ?? 999) - (LEVEL_RANK.get(b.id) ?? 999));
}

/**
 * Dynamically groups `agy` available models into canonical base models with
 * OpenCode thinking-level `variants`. Contains zero hardcoded model names.
 *
 * When `baseModels` (from ACP `configOptions[id="model"]`) is provided, those
 * canonical base IDs govern grouping so non-effort suffixes (like `-neon`) are
 * never misclassified. When only CLI models are available, a safe suffix +
 * label/sibling heuristic is used.
 */
export function buildCatalogModels(opts: {
  availableModels: readonly AcpModelInfo[];
  baseModels?: readonly AcpBaseModelOption[];
  previousModels?: readonly CatalogModelEntry[];
  learnedContextLimit?: number;
}): CatalogModelEntry[] {
  const prevById = new Map<string, CatalogModelEntry>();
  for (const prev of opts.previousModels ?? []) {
    prevById.set(prev.id, prev);
  }

  const baseOptions = opts.baseModels ?? [];
  const baseNameById = new Map<string, string>(baseOptions.map((b) => [b.value, b.name]));
  const sortedBaseIds = [...baseNameById.keys()].sort((a, b) => b.length - a.length);

  interface GroupBuilder {
    id: string;
    name: string;
    firstRawModelId: string;
    defaultVariant?: ThoughtLevel;
    variants: Map<ThoughtLevel, CatalogVariantEntry>;
  }

  const groups = new Map<string, GroupBuilder>();
  const unmatched: AcpModelInfo[] = [];

  // Pass 1: Match against canonical base models reported by ACP configOptions
  if (sortedBaseIds.length > 0) {
    for (const raw of opts.availableModels) {
      if (baseNameById.has(raw.modelId)) {
        const existing = groups.get(raw.modelId);
        if (!existing) {
          groups.set(raw.modelId, {
            id: raw.modelId,
            name: baseNameById.get(raw.modelId) ?? raw.name ?? raw.modelId,
            firstRawModelId: raw.modelId,
            variants: new Map(),
          });
        }
        continue;
      }

      let matched = false;
      for (const baseId of sortedBaseIds) {
        if (!raw.modelId.startsWith(`${baseId}-`)) continue;
        const suffix = raw.modelId.slice(baseId.length + 1).toLowerCase();
        if (!isThoughtLevel(suffix)) continue;
        let group = groups.get(baseId);
        if (!group) {
          group = {
            id: baseId,
            name: baseNameById.get(baseId) ?? stripTrailingLevelFromName(raw.name ?? baseId, suffix),
            firstRawModelId: raw.modelId,
            defaultVariant: suffix,
            variants: new Map(),
          };
          groups.set(baseId, group);
        }
        if (!group.variants.has(suffix)) {
          group.variants.set(suffix, {
            id: suffix,
            rawModelId: raw.modelId,
            ...(raw.name !== undefined ? { label: raw.name } : {}),
          });
        }
        matched = true;
        break;
      }
      if (!matched) unmatched.push(raw);
    }
  } else {
    unmatched.push(...opts.availableModels);
  }

  // Pass 2: Fallback suffix grouping for CLI-only discovery or unmatched entries
  if (unmatched.length > 0) {
    const candidateCounts = new Map<string, number>();
    for (const raw of unmatched) {
      const parsed = extractLevelFromSuffix(raw.modelId, raw.name);
      if (parsed) {
        candidateCounts.set(parsed.baseId, (candidateCounts.get(parsed.baseId) ?? 0) + 1);
      }
    }

    for (const raw of unmatched) {
      const parsed = extractLevelFromSuffix(raw.modelId, raw.name);
      const labelMatchesLevel =
        parsed !== undefined &&
        raw.name !== undefined &&
        stripTrailingLevelFromName(raw.name, parsed.level) !== raw.name.trim();
      const shouldGroup =
        parsed !== undefined && ((candidateCounts.get(parsed.baseId) ?? 0) >= 2 || labelMatchesLevel);

      if (shouldGroup && parsed) {
        let group = groups.get(parsed.baseId);
        if (!group) {
          group = {
            id: parsed.baseId,
            name: parsed.baseName,
            firstRawModelId: raw.modelId,
            defaultVariant: parsed.level,
            variants: new Map(),
          };
          groups.set(parsed.baseId, group);
        }
        if (!group.variants.has(parsed.level)) {
          group.variants.set(parsed.level, {
            id: parsed.level,
            rawModelId: raw.modelId,
            ...(raw.name !== undefined ? { label: raw.name } : {}),
          });
        }
      } else if (!groups.has(raw.modelId)) {
        groups.set(raw.modelId, {
          id: raw.modelId,
          name: raw.name ?? raw.modelId,
          firstRawModelId: raw.modelId,
          variants: new Map(),
        });
      }
    }
  }

  const out: CatalogModelEntry[] = [];
  const seenIds = new Set<string>();

  for (const group of groups.values()) {
    seenIds.add(group.id);
    const variants = sortVariants([...group.variants.values()]);
    const defaultVariant =
      group.defaultVariant && group.variants.has(group.defaultVariant)
        ? group.defaultVariant
        : variants[0]?.id;
    const rawModelId =
      (defaultVariant ? group.variants.get(defaultVariant)?.rawModelId : undefined) ?? group.firstRawModelId;
    const prev = prevById.get(group.id);
    out.push({
      id: group.id,
      name: group.name,
      family: inferModelFamily(group.id),
      rawModelId,
      variants,
      ...(defaultVariant ? { defaultVariant } : {}),
      ...(prev?.contextLimit !== undefined
        ? { contextLimit: prev.contextLimit }
        : opts.learnedContextLimit !== undefined
          ? { contextLimit: opts.learnedContextLimit }
          : {}),
    });
  }

  // Keep omitted previously known models as hidden so historical sessions keep resolving
  for (const prev of opts.previousModels ?? []) {
    if (seenIds.has(prev.id)) continue;
    out.push({ ...prev, hidden: true });
  }

  return out;
}

export interface ResolvedAgyModel {
  baseModelId: string;
  rawModelId: string;
  thoughtLevel?: ThoughtLevel;
}

/**
 * Resolves an OpenCode `(modelId, variant)` selection to the exact `agy` model ID
 * and `thought_level` config option.
 */
export function resolveTargetAgyModel(
  catalog: readonly CatalogModelEntry[],
  requestedModelId: string,
  requestedVariant?: string,
  explicitRawModelId?: string,
): ResolvedAgyModel {
  const normalizedVariant = requestedVariant?.trim().toLowerCase();
  const byBase = catalog.find((m) => m.id === requestedModelId);

  if (byBase) {
    if (explicitRawModelId) {
      const matched = byBase.variants.find((v) => v.rawModelId === explicitRawModelId);
      if (matched) {
        return { baseModelId: byBase.id, rawModelId: matched.rawModelId, thoughtLevel: matched.id };
      }
    }
    if (normalizedVariant && isThoughtLevel(normalizedVariant)) {
      const matched = byBase.variants.find((v) => v.id === normalizedVariant);
      if (matched) {
        return { baseModelId: byBase.id, rawModelId: matched.rawModelId, thoughtLevel: matched.id };
      }
      return {
        baseModelId: byBase.id,
        rawModelId: byBase.variants.length > 0 ? `${byBase.id}-${normalizedVariant}` : byBase.rawModelId,
        thoughtLevel: normalizedVariant,
      };
    }
    const defaultVariant = byBase.defaultVariant;
    const defaultEntry = defaultVariant
      ? byBase.variants.find((v) => v.id === defaultVariant)
      : byBase.variants[0];
    if (defaultEntry) {
      return {
        baseModelId: byBase.id,
        rawModelId: defaultEntry.rawModelId,
        thoughtLevel: defaultEntry.id,
      };
    }
    return { baseModelId: byBase.id, rawModelId: byBase.rawModelId };
  }

  // Direct match against a variant's rawModelId (compatibility for callers passing unsuffixed/raw IDs)
  for (const entry of catalog) {
    const matched = entry.variants.find((v) => v.rawModelId === requestedModelId);
    if (matched) {
      return { baseModelId: entry.id, rawModelId: matched.rawModelId, thoughtLevel: matched.id };
    }
  }

  if (explicitRawModelId) {
    return {
      baseModelId: requestedModelId,
      rawModelId: explicitRawModelId,
      ...(normalizedVariant && isThoughtLevel(normalizedVariant) ? { thoughtLevel: normalizedVariant } : {}),
    };
  }

  const parsed = extractLevelFromSuffix(requestedModelId);
  if (parsed) {
    return { baseModelId: parsed.baseId, rawModelId: requestedModelId, thoughtLevel: parsed.level };
  }

  return {
    baseModelId: requestedModelId,
    rawModelId:
      normalizedVariant && isThoughtLevel(normalizedVariant)
        ? `${requestedModelId}-${normalizedVariant}`
        : requestedModelId,
    ...(normalizedVariant && isThoughtLevel(normalizedVariant) ? { thoughtLevel: normalizedVariant } : {}),
  };
}

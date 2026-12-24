import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { bindingCacheDir } from "../../shared/constants.js";
import type { AcpTierInfo, CatalogModelEntry, CatalogVariantEntry } from "../../shared/types.js";
import { isThoughtLevel } from "./variants.js";

export interface PersistedCatalogBucket {
  models: CatalogModelEntry[];
  tier?: AcpTierInfo;
  updatedAt: number;
}

interface CatalogCacheFile {
  version: 1;
  buckets: Record<string, PersistedCatalogBucket>;
}

function parseVariant(raw: unknown): CatalogVariantEntry | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !isThoughtLevel(r.id)) return undefined;
  if (typeof r.rawModelId !== "string" || !r.rawModelId) return undefined;
  return {
    id: r.id,
    rawModelId: r.rawModelId,
    ...(typeof r.label === "string" ? { label: r.label } : {}),
  };
}

function parseModel(raw: unknown): CatalogModelEntry | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return undefined;
  if (typeof r.name !== "string" || !r.name) return undefined;
  if (typeof r.rawModelId !== "string" || !r.rawModelId) return undefined;
  const variants = Array.isArray(r.variants)
    ? r.variants.map(parseVariant).filter((v): v is CatalogVariantEntry => v !== undefined)
    : [];
  const defaultVariant =
    typeof r.defaultVariant === "string" && isThoughtLevel(r.defaultVariant) ? r.defaultVariant : undefined;
  const contextLimit =
    typeof r.contextLimit === "number" && Number.isInteger(r.contextLimit) && r.contextLimit > 0
      ? r.contextLimit
      : undefined;

  return {
    id: r.id,
    name: r.name,
    family: typeof r.family === "string" ? r.family : "other",
    rawModelId: r.rawModelId,
    variants,
    ...(defaultVariant ? { defaultVariant } : {}),
    ...(contextLimit !== undefined ? { contextLimit } : {}),
    ...(r.hidden === true ? { hidden: true } : {}),
  };
}

function parseTier(raw: unknown): AcpTierInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== "string" || !r.name) return undefined;
  return {
    name: r.name,
    ...(typeof r.id === "string" ? { id: r.id } : {}),
    ...(typeof r.upgradeUri === "string" ? { upgradeUri: r.upgradeUri } : {}),
  };
}

export interface CatalogCacheLike {
  load(identity: string): Promise<PersistedCatalogBucket | undefined>;
  save(identity: string, bucket: PersistedCatalogBucket): Promise<void>;
}

export class DiskCatalogCache implements CatalogCacheLike {
  private readonly filePath: string;

  constructor(cacheDir: string = bindingCacheDir()) {
    this.filePath = path.join(cacheDir, "catalog.json");
  }

  private async readAll(): Promise<CatalogCacheFile> {
    try {
      const text = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(text) as Partial<CatalogCacheFile>;
      if (parsed && parsed.version === 1 && parsed.buckets && typeof parsed.buckets === "object") {
        return parsed as CatalogCacheFile;
      }
    } catch {
      // ignore missing/corrupt cache
    }
    return { version: 1, buckets: {} };
  }

  async load(identity: string): Promise<PersistedCatalogBucket | undefined> {
    const file = await this.readAll();
    const raw = file.buckets[identity];
    if (!raw || !Array.isArray(raw.models)) return undefined;
    const models = raw.models.map(parseModel).filter((m): m is CatalogModelEntry => m !== undefined);
    if (models.length === 0) return undefined;
    return {
      models,
      tier: parseTier(raw.tier),
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
    };
  }

  async save(identity: string, bucket: PersistedCatalogBucket): Promise<void> {
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const file = await this.readAll();
    file.buckets[identity] = bucket;
    const tmp = `${this.filePath}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
      await rename(tmp, this.filePath);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }
}

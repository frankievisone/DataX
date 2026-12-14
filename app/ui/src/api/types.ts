// Types shared with the Rust core. Source of truth: docs/app-api.md.

export type Entity = "person" | "business";

export interface Audience {
  entity: Entity;
  /** Trait expression for the entity itself; null = everyone. */
  expr: string | null;
  /** People only: traits of their employer. */
  employer_expr: string | null;
}

export interface Info {
  people: number;
  businesses: number;
  build_date: string;
  snapshot_id: string;
  schema_version: number;
  low_memory_mode: boolean;
  opt_outs: number;
  synthetic: boolean;
}

export interface TraitHit {
  code: string;
  label: string;
  domain: string;
  size: number;
  availability_note: string | null;
  score: number;
}

export interface CountResult {
  count: number;
  ms: number;
  description: string;
}

export type Row = Record<string, string | number | null>;

export interface PreviewResult {
  columns: string[];
  rows: Row[];
  total: number;
  ms: number;
}

export interface ExportResult {
  rows: number;
  path: string;
  seconds: number;
}

export interface SavedAudience extends Audience {
  name: string;
  saved_at: string;
}

export interface OptOutEntry {
  entity: Entity;
  kind: "email" | "phone" | "name";
  value_masked: string;
  added_at: string;
  matched: boolean;
}

export type PlaceLevel = "state" | "county" | "zip5" | "dma" | "cbsa";

export type ErrorCode =
  | "LOCKED"
  | "WRONG_PASSPHRASE"
  | "DRIVE_NOT_FOUND"
  | "UNKNOWN_TRAIT"
  | "BAD_EXPRESSION"
  | "INVALID"
  | "EXPORT_FAILED"
  | "DISK_FULL"
  | "INTERNAL";

export class ApiError extends Error {
  constructor(public code: ErrorCode, message: string) {
    super(message);
  }
}

export type LockReason = "idle" | "drive_removed" | "user";

/** Everything the UI can ask of the core. Implemented by tauri.ts (real) and mock.ts (dev). */
export interface Api {
  findDrives(): Promise<{ path: string; label: string }[]>;
  unlock(drive: string, passphrase: string): Promise<Info>;
  lock(): Promise<void>;
  info(): Promise<Info>;
  searchTraits(entity: Entity, query: string, limit?: number, includeGeo?: boolean): Promise<TraitHit[]>;
  listPlaces(entity: Entity, level: PlaceLevel, parent?: string): Promise<TraitHit[]>;
  count(audience: Audience): Promise<CountResult>;
  preview(audience: Audience, opts: { limit: number; offset: number; sort?: string; desc?: boolean; reveal?: boolean }): Promise<PreviewResult>;
  export(audience: Audience, opts: { label: string; columns?: string[]; maxIdentifiers?: number; path?: string },
         onProgress?: (done: number, total: number) => void): Promise<ExportResult>;
  optoutAdd(entity: Entity, kind: "email" | "phone", value: string): Promise<{ matched: number }>;
  optoutList(): Promise<{ entries: OptOutEntry[]; total: number }>;
  savedList(): Promise<SavedAudience[]>;
  savedPut(name: string, audience: Audience): Promise<void>;
  savedDelete(name: string): Promise<boolean>;
  onLocked(handler: (reason: LockReason) => void): () => void;
}

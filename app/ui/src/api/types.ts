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
  /** Problems found when the drive was opened (e.g. the opt-out list restored from its copy). */
  warnings: string[];
  /** "Known limits of the data", written by the build from compliance.yaml. */
  known_limits?: string[];
  /** Export layouts in display order (engine/audience_engine/export_layouts.json). */
  export_layouts?: ExportLayout[];
}

export interface ExportLayout {
  /** standard, emails, phones, mailing, meta, google */
  name: string;
  label: string;
  /** May contain {k}: emails and phones per record. */
  summary: string;
}

/** Used when the core doesn't list layouts (older builds): full records only. */
export const STANDARD_LAYOUT: ExportLayout = {
  name: "standard", label: "Full records",
  summary: "One row per record with the columns you choose, up to {k} emails and phones each.",
};

export interface TraitHit {
  code: string;
  label: string;
  domain: string;
  size: number;
  availability_note: string | null;
  score: number;
}

export interface Reach {
  email: number;
  phone: number;
}

export interface CountResult {
  count: number;
  ms: number;
  description: string;
  /** How many have at least one email / phone; null on drives built before this existed. */
  reach: Reach | null;
}

export type Row = Record<string, string | number | null>;

export interface PreviewResult {
  columns: string[];
  rows: Row[];
  total: number;
  ms: number;
}

export interface ExportResult {
  /** Rows written over all files (full records: one per record). */
  rows: number;
  /** Records in the audience. */
  records: number;
  /** The first file; `paths` lists every file of a split export. */
  path: string;
  paths: string[];
  /** The data sheet written next to the export, if any. */
  data_sheet: string | null;
  seconds: number;
}

export interface ExportOptions {
  label: string;
  columns?: string[];
  maxIdentifiers?: number;
  path?: string;
  layout?: string;
  /** Split into files of this many rows. */
  splitRows?: number;
  /** Write a data sheet next to the export (default true). */
  dataSheet?: boolean;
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

export interface ExportLogEntry {
  time: string;
  audience: string;
  entity: Entity;
  expr: string | null;
  employer_expr: string | null;
  rows: number;
  file: string | null;
  columns?: string[] | null;
  seconds?: number;
  layout?: string;
  records?: number;
  files?: string[];
  data_sheet?: string;
}

/** Columns the core can export or show, per entity (core/src/store.rs PERSON_COLUMNS etc.). */
export const PERSON_COLUMNS = ["first_name", "last_name", "street", "city", "state", "zip5", "county", "dma", "cbsa", "birth_year", "gender"];
export const BUSINESS_COLUMNS = ["name", "street", "city", "state", "zip5", "county", "dma", "cbsa", "website", "industry", "employee_range"];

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
  | "DAMAGED"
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
  export(audience: Audience, opts: ExportOptions,
         onProgress?: (done: number, total: number) => void): Promise<ExportResult>;
  optoutAdd(entity: Entity, kind: "email" | "phone", value: string): Promise<{ matched: number }>;
  optoutAddPerson(firstName: string, lastName: string, zip5: string): Promise<{ matched: number }>;
  optoutImport(entity: Entity, csvPath: string): Promise<{ matched: number; rows: number }>;
  optoutList(): Promise<{ entries: OptOutEntry[]; total: number }>;
  exportLog(limit?: number): Promise<ExportLogEntry[]>;
  /** Show an exported CSV in Finder / Explorer / the file manager. */
  revealExport(path: string): Promise<void>;
  /** Native "open" dialog for a CSV file; null when cancelled. */
  pickCsvFile(): Promise<string | null>;
  /** Native "save" dialog for an export file; null when cancelled. */
  pickExportPath(defaultName: string): Promise<string | null>;
  savedList(): Promise<SavedAudience[]>;
  savedPut(name: string, audience: Audience): Promise<void>;
  savedDelete(name: string): Promise<boolean>;
  onLocked(handler: (reason: LockReason) => void): () => void;
}

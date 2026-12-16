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
  /** Person-to-employer links; 0 hides "People at businesses". Missing on older drives. */
  employment_links?: number | null;
  /** Contact kinds on the drive: "email", "phone", "maid" (mobile ad IDs). Missing on older drives. */
  contact_kinds?: string[] | null;
  /** The AUDIENCE folder this session opened. */
  drive?: string;
  /** This app's version. */
  app_version?: string;
}

export interface ExportLayout {
  /** standard, emails, phones, mailing, meta, google, maids_meta, maids_google */
  name: string;
  label: string;
  /** May contain {k}: emails and phones per record. */
  summary: string;
  /** "person" and/or "business"; missing = both. */
  entities?: string[];
  /** A contact kind the drive must have (Info.contact_kinds), e.g. "maid". */
  needs?: string | null;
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

export type Row = Record<string, string | number | null | string[]> & {
  /** With `matched: true`: the trait codes of the view's own rules that this record has. */
  _matched?: string[];
};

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
  /** Optional note and folder (`saved_meta`). */
  note?: string | null;
  folder?: string | null;
  /** The results table's column layout for this view. */
  layout?: ColumnLayout | null;
}

/** A saved view's results table: the columns turned off, those pinned left (in order), and widths in pixels (40-800). */
export interface ColumnLayout {
  /** Columns hidden in the results table. */
  columns?: string[];
  pinned?: string[];
  widths?: Record<string, number>;
}

/** The export dialog's choices kept under a name (`data/presets.enc`). Never people. */
export interface ExportPreset {
  name: string;
  entity: Entity;
  settings: PresetSettings;
  saved_at: string;
}

export interface PresetSettings {
  layout?: string;
  columns?: string[];
  maxIdentifiers?: number;
  splitRows?: number;
  dataSheet?: boolean;
}

/** One line of logs/optouts.log; identifiers masked. */
export interface OptOutLogEntry {
  time: string;
  action: "added" | "imported" | "removed";
  entity: Entity;
  kind: "email" | "phone" | "name" | "csv";
  /** Masked identifier, "(name)", or the CSV file name for an import. */
  value_masked: string;
  records: number;
  rows?: number;
  reason?: string;
  added_at?: string;
}

export interface OptOutEntry {
  /** Position in the stored list: with `added_at`, names the request for `optoutRemove`. */
  index: number;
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
  /** Whether the first file is still in the drive's exports folder (absent in older app versions). */
  on_drive?: boolean;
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
  | "CANCELLED"
  | "INTERNAL";

export class ApiError extends Error {
  constructor(public code: ErrorCode, message: string) {
    super(message);
  }
}

export type LockReason = "idle" | "drive_removed" | "user";

/** Everything the UI can ask of the core. Implemented by tauri.ts (real) and mock.ts (dev). */
/** A trait category (domain) and its groups (trait names), for "All categories". */
export interface TraitCategory { domain: string; traits: number; names: { name: string; traits: number }[] }
export interface BrowseItem { code: string; label: string; domain: string; name: string; size: number; availability_note: string | null }
export interface BrowseOptions { name?: string; filter?: string; sort?: "size" | "label"; offset?: number; limit?: number }

/** One value of a breakdown: how many in the audience and in everyone have it. */
export interface InsightValue { value: string; count: number; everyone: number }
export interface InsightBreakdown { dimension: string; label: string; values: InsightValue[] }
export interface InsightTrait {
  code: string; label: string; domain: string;
  /** In the audience (sample) and in everyone (sample). */
  count: number; everyone: number;
  /** Already part of the audience's own definition. */
  in_definition: boolean;
}
/** docs/app-api.md, `insight`. Counts in `profile` are from a sample of every Nth record. */
export interface Insight {
  entity: Entity; count: number; everyone: number;
  breakdowns: InsightBreakdown[];
  profile: {
    sample_every: number; audience: number; everyone: number; min_count: number; too_small: boolean;
    standouts: InsightTrait[]; common: InsightTrait[];
  };
}

export interface Api {
  findDrives(): Promise<{ path: string; label: string }[]>;
  unlock(drive: string, passphrase: string): Promise<Info>;
  lock(): Promise<void>;
  info(): Promise<Info>;
  searchTraits(entity: Entity, query: string, limit?: number, includeGeo?: boolean): Promise<TraitHit[]>;
  /** Every trait category but geography, A-Z (docs/app-api.md `trait_categories`). */
  traitCategories(entity: Entity): Promise<TraitCategory[]>;
  /** One category's traits, filtered and sorted, a page at a time (`browse_traits`). */
  browseTraits(entity: Entity, domain: string, opts?: BrowseOptions): Promise<{ total: number; items: BrowseItem[] }>;
  listPlaces(entity: Entity, level: PlaceLevel, parent?: string): Promise<TraitHit[]>;
  count(audience: Audience): Promise<CountResult>;
  preview(audience: Audience, opts: { limit: number; offset: number; sort?: string; desc?: boolean; reveal?: boolean; matched?: boolean }): Promise<PreviewResult>;
  export(audience: Audience, opts: ExportOptions,
         onProgress?: (done: number, total: number) => void): Promise<ExportResult>;
  /** Stop the running export: it ends with CANCELLED and keeps no file. False: none running. */
  cancelExport(): Promise<boolean>;
  /** New passphrase for the drive; WRONG_PASSPHRASE if `current` is not right, INVALID if `next` is too weak. */
  changePassphrase(current: string, next: string): Promise<void>;
  insight(audience: Audience): Promise<Insight>;
  /** Write the insight as a CSV (default: exports/<label>-insight-<date>.csv). */
  insightExport(audience: Audience, label: string, path?: string): Promise<{ path: string; rows: number }>;
  optoutAdd(entity: Entity, kind: "email" | "phone", value: string): Promise<{ matched: number }>;
  optoutAddPerson(firstName: string, lastName: string, zip5: string): Promise<{ matched: number }>;
  optoutImport(entity: Entity, csvPath: string): Promise<{ matched: number; rows: number }>;
  optoutList(): Promise<{ entries: OptOutEntry[]; total: number }>;
  /** Take back an opt-out request (every record of it), with a reason; logged, masked, to logs/optouts.log.
   *  INVALID when the reason is empty or the list changed since it was read. */
  optoutRemove(index: number, addedAt: string, reason: string): Promise<{ restored: number }>;
  /** Delete exported files (bare names) from the drive's exports folder; names already gone are skipped. */
  deleteExports(files: string[]): Promise<{ deleted: number }>;
  /** Seconds before the idle lock; null when locked. Asking does not count as use. */
  idleLeft(): Promise<number | null>;
  /** Count as use, so the idle lock starts over. */
  keepAlive(): Promise<void>;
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
  /** Note, folder and column layout of a saved view; null or blank clears each. */
  savedMeta(name: string, note: string | null, folder: string | null, layout: ColumnLayout | null): Promise<void>;
  presetList(): Promise<ExportPreset[]>;
  presetPut(name: string, entity: Entity, settings: PresetSettings): Promise<void>;
  presetDelete(name: string): Promise<boolean>;
  /** Opt-out activity (added, imported, removed), newest first. */
  optoutLog(limit?: number): Promise<OptOutLogEntry[]>;
  onLocked(handler: (reason: LockReason) => void): () => void;
}

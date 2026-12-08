import { system, world } from "@minecraft/server";
import { DEFAULT_LOOKBACK_MS, LEVELS, matchesFilter } from "./core.js";
import { segmentCodec } from "./segment-codec.js";

const META_KEY = "blf:store_meta";
const SEGMENT_PREFIX = "blf:segment_";
const LEGACY_CHUNK_PREFIX = "blf:store_";
const TARGET_SEGMENT_CHARS = 12000;
const MAX_ENTRIES = 256000;
const LEGACY_MAX_CHUNKS = 64;
const STORE_VERSION = 2;
const COMPACT_FORMAT = "compact-v1";
// This order is part of the compact format.
const COMPACT_LEVELS = ["debug", "info", "warn", "error", "fatal"];
const ENTRY_FIELDS = new Set(["id", "receivedAt", "source", "level", "message", "context"]);
const DEFAULT_PAGE_FILTER = Object.freeze({
  levels: LEVELS,
  source: "",
  query: "",
  lookbackMs: DEFAULT_LOOKBACK_MS
});

function segmentKey(index) {
  return `${SEGMENT_PREFIX}${index}`;
}

function readStoredSegment(index) {
  const key = segmentKey(index);
  const serialized = world.getDynamicProperty(key);
  if (typeof serialized !== "string") throw new Error(`Missing dynamic property ${key}`);
  return serialized;
}

function readSegment(index) {
  const serialized = readStoredSegment(index);
  const data = JSON.parse(segmentCodec.decode(serialized));
  if (Array.isArray(data)) return { rows: data, savings: 0 };
  if (data?.format !== COMPACT_FORMAT || !Number.isSafeInteger(data.base)
      || !Array.isArray(data.sources) || !Array.isArray(data.rows)) {
    throw new Error(`Invalid log segment ${segmentKey(index)}`);
  }
  return { ...data, savings: TARGET_SEGMENT_CHARS - serialized.length };
}

function compactSegment(entries) {
  const base = Date.parse(entries[0]?.receivedAt);
  if (!Number.isSafeInteger(base)) return undefined;
  const sourceIndexes = new Map();
  const rows = [];
  for (const entry of entries) {
    const { id, receivedAt, source, level, message, context } = entry;
    const time = Date.parse(receivedAt);
    const levelIndex = COMPACT_LEVELS.indexOf(level);
    if (!Number.isSafeInteger(time - base) || new Date(time).toISOString() !== receivedAt
        || typeof id !== "string" || typeof source !== "string" || typeof message !== "string"
        || levelIndex === -1 || Object.keys(entry).some((key) => !ENTRY_FIELDS.has(key))) {
      return undefined;
    }
    if (!sourceIndexes.has(source)) sourceIndexes.set(source, sourceIndexes.size);
    const row = [id, time - base, sourceIndexes.get(source), levelIndex, message];
    if (context !== undefined) row.push(context);
    rows.push(row);
  }
  const packed = JSON.stringify({ format: COMPACT_FORMAT, base, sources: [...sourceIndexes.keys()], rows });
  return packed.length < JSON.stringify(entries).length ? packed : undefined;
}

function unpackRow(segment, row, time) {
  const [id, , sourceIndex, levelIndex, message, context] = row;
  const entry = { id, source: segment.sources[sourceIndex], level: COMPACT_LEVELS[levelIndex], message };
  if (time !== undefined) entry.receivedAt = new Date(time).toISOString();
  if (row.length > 5) entry.context = context;
  return entry;
}

export class LogStore {
  #totalEntries = 0;
  #sequence = 0;
  #firstSegment = 0;
  #activeSegment = 0;
  #activeEntries = [];
  #compactSavings = 0;
  #comparisonPrepared;

  load() {
    try {
      const rawMeta = world.getDynamicProperty(META_KEY);
      if (typeof rawMeta !== "string") return true;
      const meta = JSON.parse(rawMeta);
      if (meta.version === STORE_VERSION) this.#loadSegmented(meta);
      else if (Number.isInteger(meta.chunks)) this.#migrateLegacy(meta);
      else throw new Error("Unknown log storage format");
      return true;
    } catch (error) {
      console.warn(`[BedLog] Could not load persisted history: ${error}`);
      this.#resetMemory();
      return false;
    }
  }

  add(input) {
    const now = new Date();
    this.#sequence += 1;
    const entry = {
      id: `${now.getTime().toString(36)}-${this.#sequence.toString(36)}`,
      receivedAt: now.toISOString(),
      ...input
    };
    this.#activeEntries.push(entry);
    try {
      this.#persistAppend();
    } catch (error) {
      this.#activeEntries.pop();
      this.#sequence -= 1;
      throw error;
    }
    this.#totalEntries += 1;
    this.#enforceRetention();
    this.#persistMeta();
    return entry;
  }

  stats() {
    const completedSegments = this.#activeSegment - this.#firstSegment;
    const estimatedStorageBytes = completedSegments * TARGET_SEGMENT_CHARS
      - this.#compactSavings + JSON.stringify(this.#activeEntries).length;
    return {
      entries: this.#totalEntries,
      maxEntries: MAX_ENTRIES,
      segments: completedSegments + 1,
      estimatedStorageBytes
    };
  }

  async prepareComparison(mode) {
    const segments = this.#activeSegment - this.#firstSegment;
    if (this.#comparisonPrepared === mode) return { segments, alreadyPrepared: true };
    let savings = 0;
    for (let index = this.#firstSegment; index < this.#activeSegment; index += 1) {
      const stored = readStoredSegment(index);
      const json = segmentCodec.decode(stored);
      const data = JSON.parse(json);
      if (!Array.isArray(data) && data?.format !== COMPACT_FORMAT) {
        throw new Error(`Unknown log segment format at ${index}`);
      }
      const compact = Array.isArray(data) ? compactSegment(data) : json;
      const encoded = compact === undefined
        ? json
        : mode === "deflate" ? segmentCodec.encode(compact) : compact;
      if (encoded !== stored) world.setDynamicProperty(segmentKey(index), encoded);
      savings += TARGET_SEGMENT_CHARS - encoded.length;
      if ((index - this.#firstSegment + 1) % 4 === 0) await system.waitTicks(1);
    }
    this.#compactSavings = savings;
    this.#comparisonPrepared = mode;
    this.#persistMeta();
    return { segments, alreadyPrepared: false };
  }

  async page({ cursor, limit = 50, filter = DEFAULT_PAGE_FILTER } = {}) {
    const results = [];
    const cutoff = Number.isFinite(filter.lookbackMs) && filter.lookbackMs > 0
      ? Date.now() - filter.lookbackMs
      : undefined;
    const entryFilter = { ...filter, lookbackMs: undefined };
    let segmentIndex = cursor?.segment ?? this.#activeSegment;
    let offset = cursor?.offset;
    let scannedSegments = 0;

    while (segmentIndex >= this.#firstSegment && results.length < limit) {
      const segment = segmentIndex === this.#activeSegment
        ? { rows: this.#activeEntries }
        : readSegment(segmentIndex);
      const { rows, base } = segment;

      let entryIndex = offset === undefined ? rows.length - 1 : Math.min(offset, rows.length - 1);
      for (; entryIndex >= 0; entryIndex -= 1) {
        const row = rows[entryIndex];
        let receivedAt;
        if (base !== undefined) receivedAt = base + row[1];
        else if (cutoff !== undefined) receivedAt = Date.parse(row.receivedAt);
        if (cutoff !== undefined && Number.isFinite(receivedAt) && receivedAt < cutoff) {
          return { entries: results, nextCursor: undefined, scannedSegments: scannedSegments + 1 };
        }
        const entry = base !== undefined ? unpackRow(segment, row) : row;
        if (!matchesFilter(entry, entryFilter)) continue;
        if (base !== undefined) entry.receivedAt = new Date(receivedAt).toISOString();
        results.push(entry);
        if (results.length === limit) {
          const nextCursor = this.#nextCursor(segmentIndex, entryIndex);
          return { entries: results, nextCursor, scannedSegments: scannedSegments + 1 };
        }
      }

      segmentIndex -= 1;
      offset = undefined;
      scannedSegments += 1;
      if (scannedSegments % 4 === 0 && segmentIndex >= this.#firstSegment) {
        await system.waitTicks(1);
      }
    }

    return { entries: results, nextCursor: undefined, scannedSegments };
  }

  #nextCursor(segmentIndex, entryIndex) {
    if (entryIndex > 0) return { segment: segmentIndex, offset: entryIndex - 1 };
    if (segmentIndex > this.#firstSegment) return { segment: segmentIndex - 1 };
    return undefined;
  }

  #loadSegmented(meta) {
    const first = Number(meta.firstSegment);
    const active = Number(meta.activeSegment);
    if (!Number.isInteger(first) || !Number.isInteger(active) || first < 0 || active < first) {
      throw new Error("Invalid segmented storage metadata");
    }
    const segment = readSegment(active);
    this.#activeEntries = segment.base === undefined
      ? segment.rows
      : segment.rows.map((row) => unpackRow(segment, row, segment.base + row[1]));
    this.#firstSegment = first;
    this.#activeSegment = active;
    this.#sequence = Number(meta.sequence) || 0;
    this.#totalEntries = Number(meta.entries) || this.#activeEntries.length;
    this.#compactSavings = Number(meta.compactSavings) || 0;
    this.#comparisonPrepared = meta.comparisonPrepared;
    this.#enforceRetention();
    this.#persistMeta();
  }

  #migrateLegacy(meta) {
    if (meta.chunks < 0 || meta.chunks > LEGACY_MAX_CHUNKS) throw new Error("Invalid legacy storage metadata");
    let serialized = "";
    for (let index = 0; index < meta.chunks; index += 1) {
      const chunk = world.getDynamicProperty(`${LEGACY_CHUNK_PREFIX}${index}`);
      if (typeof chunk !== "string") throw new Error(`Missing legacy storage chunk ${index}`);
      serialized += chunk;
    }
    const entries = JSON.parse(serialized || "[]");
    if (!Array.isArray(entries)) throw new Error("Legacy history is not an array");
    const retainedEntries = entries.slice(-MAX_ENTRIES);
    this.#sequence = Number(meta.sequence) || 0;
    this.#writeFreshSegments(retainedEntries);
    for (let index = 0; index < meta.chunks; index += 1) {
      world.setDynamicProperty(`${LEGACY_CHUNK_PREFIX}${index}`, undefined);
    }
    console.log(`[BedLog] Migrated ${retainedEntries.length} entries to segmented storage.`);
  }

  #writeFreshSegments(entries) {
    this.#firstSegment = 0;
    this.#activeSegment = 0;
    this.#activeEntries = [];
    this.#totalEntries = entries.length;
    for (const entry of entries) {
      const candidate = [...this.#activeEntries, entry];
      if (this.#activeEntries.length > 0 && JSON.stringify(candidate).length > TARGET_SEGMENT_CHARS) {
        world.setDynamicProperty(segmentKey(this.#activeSegment), JSON.stringify(this.#activeEntries));
        this.#activeSegment += 1;
        this.#activeEntries = [entry];
      } else {
        this.#activeEntries = candidate;
      }
    }
    world.setDynamicProperty(segmentKey(this.#activeSegment), JSON.stringify(this.#activeEntries));
    this.#persistMeta();
  }

  #persistAppend() {
    const serialized = JSON.stringify(this.#activeEntries);
    if (serialized.length <= TARGET_SEGMENT_CHARS || this.#activeEntries.length === 1) {
      world.setDynamicProperty(segmentKey(this.#activeSegment), serialized);
      return;
    }
    const newest = this.#activeEntries[this.#activeEntries.length - 1];
    const compact = compactSegment(this.#activeEntries.slice(0, -1));
    const packed = compact === undefined ? undefined : segmentCodec.encode(compact);
    const next = this.#activeSegment + 1;
    world.setDynamicProperty(segmentKey(next), JSON.stringify([newest]));
    // The active index only moves after both segment writes succeed.
    if (packed !== undefined) {
      world.setDynamicProperty(segmentKey(this.#activeSegment), packed);
      this.#compactSavings += TARGET_SEGMENT_CHARS - packed.length;
    }
    this.#activeSegment = next;
    this.#activeEntries = [newest];
  }

  #enforceRetention() {
    while (this.#totalEntries > MAX_ENTRIES && this.#firstSegment < this.#activeSegment) {
      const oldest = readSegment(this.#firstSegment);
      world.setDynamicProperty(segmentKey(this.#firstSegment), undefined);
      this.#firstSegment += 1;
      this.#totalEntries -= oldest.rows.length;
      this.#compactSavings -= oldest.savings;
    }
  }

  #persistMeta() {
    world.setDynamicProperty(META_KEY, JSON.stringify({
      version: STORE_VERSION,
      sequence: this.#sequence,
      firstSegment: this.#firstSegment,
      activeSegment: this.#activeSegment,
      entries: this.#totalEntries,
      compactSavings: this.#compactSavings,
      comparisonPrepared: this.#comparisonPrepared
    }));
  }

  #resetMemory() {
    this.#totalEntries = 0;
    this.#sequence = 0;
    this.#firstSegment = 0;
    this.#activeSegment = 0;
    this.#activeEntries = [];
    this.#compactSavings = 0;
    this.#comparisonPrepared = undefined;
  }
}


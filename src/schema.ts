import { z } from 'zod';
import {
  isItemState,
  payloadHash,
  readBigInts,
  readEntryRef,
  readFlags,
  type CategoryState,
  type Item,
  type ItemState,
  type SyncRequest,
} from './models.js';

const bigintLike = z
  .union([z.bigint(), z.number().int(), z.string().regex(/^-?\d+$/)])
  .transform((value) => (typeof value === 'bigint' ? value : BigInt(value)));

const numberLike = z
  .union([z.number(), z.bigint(), z.string().regex(/^-?\d+(\.\d+)?$/)])
  .transform((value) => (typeof value === 'number' ? value : Number(value)));

const bigIntMap = z.record(z.string(), bigintLike);
const flagMap = z.record(z.string(), z.boolean());

const timestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const entryRefSchema = z.object({
  source: bigintLike,
  url: z.string().min(1).max(4096),
  title: z.string().max(1024).default(''),
});

export const itemStateSchema = z.object({
  entry: entryRefSchema,
  url: z.string().min(1).max(4096),
  number: numberLike.default(-1),
  flags: flagMap.default({}),
  values: bigIntMap.default({}),
  times: bigIntMap.default({}),
});

export const entryStateSchema = z.object({
  ref: entryRefSchema,
  time: timestamp.default(0),
  items: z.array(itemStateSchema).max(100_000),
});

export const categorySchema = z.object({
  name: z.string().min(1).max(512),
  order: bigintLike.default(0n),
  flags: bigintLike.default(0n),
});

export const itemSchema = z.object({
  repo: z.string().min(1).max(64),
  kind: z.string().min(1).max(64),
  time: timestamp,
  hash: bigintLike.optional(),
  payload: z.union([itemStateSchema, categorySchema]),
});

export const syncRequestSchema = z.object({
  root: bigintLike.default(0n),
  data: z.array(itemSchema).max(20_000).default([]),
});

export type ItemInput = z.infer<typeof itemSchema>;
export type SyncRequestInput = z.infer<typeof syncRequestSchema>;

export type ParseResult =
  | { ok: true; request: SyncRequest }
  | { ok: false; error: string };

export function parseSyncRequest(raw: unknown): ParseResult {
  const parsed = syncRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: formatIssues(parsed.error) };
  }

  const data: Item[] = [];
  for (const [index, input] of parsed.data.data.entries()) {
    try {
      data.push(toItem(input));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `data[${index}]: ${message}` };
    }
  }
  return { ok: true, request: { root: parsed.data.root, data } };
}

function toItem(input: ItemInput): Item {
  const payload = normalizePayload(input.payload);
  const expected = payloadHash(payload);
  if (input.hash !== undefined && input.hash !== expected) {
    const debug = JSON.stringify(payload, (_key, value) =>
      typeof value === 'bigint' 
        ? value.toString() 
        : value,
    );
    throw new Error(
      `${input.repo}/${input.kind}: hash mismatch (claimed ${input.hash}, expected ${expected}) payload=${debug.slice(0, 600)}`,
    );
  }
  const base = { repo: input.repo, kind: input.kind, time: input.time, hash: expected };
  return isItemState(payload) ? { ...base, payload } : { ...base, payload };
}

function normalizePayload(payload: unknown): ItemState | CategoryState {
  if (isItemState(payload)) {
    const state = payload as unknown as Record<string, unknown>;
    return {
      entry: readEntryRef(state.entry),
      url: String(state.url ?? ''),
      number: Number(state.number ?? -1),
      flags: readFlags(state.flags),
      values: readBigInts(state.values),
      times: readBigInts(state.times),
    };
  }
  const category = (payload ?? {}) as Record<string, unknown>;
  return {
    name: String(category.name ?? ''),
    order: typeof category.order === 'bigint' ? category.order : BigInt(Number(category.order ?? 0)),
    flags: typeof category.flags === 'bigint' ? category.flags : BigInt(Number(category.flags ?? 0)),
  };
}

export function validateEntryState(
  raw: unknown,
): { ok: true; value: z.infer<typeof entryStateSchema> } | { ok: false; error: string } {
  const parsed = entryStateSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: formatIssues(parsed.error) };
  return { ok: true, value: parsed.data };
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

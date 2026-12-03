import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { BundleFormatError, parseRecord, toLine, type BundleRecord } from './format.js';

/** Thrown when the reader of an export stream went away (client disconnected); the export stops. */
export class StreamClosedError extends Error {
  constructor() {
    super('The export stream was closed by the reader');
    this.name = 'StreamClosedError';
  }
}

/** Writes one line of text, waiting for the reader when the stream's buffer is full. */
export const writeText = async (output: Writable, text: string): Promise<void> => {
  if (output.destroyed) {
    throw new StreamClosedError();
  }
  if (output.write(text)) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      output.off('drain', onDrain);
      output.off('close', onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new StreamClosedError());
    };
    output.on('drain', onDrain);
    output.on('close', onClose);
  });
};

/** Writes one transfer record, waiting for the reader when the stream's buffer is full. */
export const writeRecord = (output: Writable, record: BundleRecord): Promise<void> =>
  writeText(output, toLine(record));

/** Limits of one NDJSON read; each defaults to none. Exceeding one throws `tooLarge`'s error. */
export type NdjsonLimits = {
  /** Bytes of the whole input. */
  maxBytes?: number;
  /** Bytes of one line (without its line break). */
  maxLineBytes?: number;
};

export type NdjsonLimitError = (what: 'bytes' | 'line', line: number, limit: number) => Error;

/**
 * Splits a byte stream into lines (`\n`, an optional `\r` before it dropped), counting bytes as they arrive so a
 * line or input over its limit is refused before it is held in memory whole.
 */
export async function* readLines(
  input: Readable,
  limits: NdjsonLimits = {},
  tooLarge: NdjsonLimitError = (what, line, limit) =>
    new Error(`Line ${line}: over the ${what} limit of ${limit}`),
): AsyncGenerator<{ line: number; text: string }> {
  const maxBytes = limits.maxBytes ?? Infinity;
  const maxLineBytes = limits.maxLineBytes ?? Infinity;
  const decoder = new StringDecoder('utf8');
  let total = 0;
  let line = 1;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const take = (tail: Buffer) => {
    const bytes = Buffer.concat([...pending, tail]);
    pending = [];
    pendingBytes = 0;
    const text = decoder.write(bytes) + decoder.end();
    return text.endsWith('\r') ? text.slice(0, -1) : text;
  };
  for await (const chunk of input as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > maxBytes) {
      input.destroy();
      throw tooLarge('bytes', line, maxBytes);
    }
    let start = 0;
    for (let index = chunk.indexOf(10, start); index !== -1; index = chunk.indexOf(10, start)) {
      if (pendingBytes + index - start > maxLineBytes) {
        input.destroy();
        throw tooLarge('line', line, maxLineBytes);
      }
      yield { line, text: take(chunk.subarray(start, index)) };
      line += 1;
      start = index + 1;
    }
    const rest = chunk.subarray(start);
    pendingBytes += rest.length;
    if (pendingBytes > maxLineBytes) {
      input.destroy();
      throw tooLarge('line', line, maxLineBytes);
    }
    if (rest.length > 0) {
      pending.push(Buffer.from(rest));
    }
  }
  if (pendingBytes > 0) {
    yield { line, text: take(Buffer.alloc(0)) };
  }
}

/** A record format read by `readFramedNdjson`: every record has a `type`; `header` comes first, `end` last. */
export type NdjsonFormat<R extends { type: string }> = {
  /** Parses and checks one line (throws on anything that is not a valid record). */
  parse: (text: string, line: number) => R;
  /** The error for a framing problem (header, end, truncation). */
  invalid: (line: number, message: string) => Error;
  limits?: NdjsonLimits;
  tooLarge?: NdjsonLimitError;
};

/**
 * Reads an NDJSON bundle record by record, validating each line and the framing: a header first, an `end`
 * record last (a truncated download has none), nothing after it. Blank lines are skipped.
 */
export async function* readFramedNdjson<R extends { type: string }>(
  input: Readable,
  format: NdjsonFormat<R>,
): AsyncGenerator<{ line: number; record: R }> {
  let line = 0;
  let headerSeen = false;
  let ended = false;
  for await (const next of readLines(input, format.limits, format.tooLarge)) {
    line = next.line;
    if (next.text.trim() === '') {
      continue;
    }
    if (ended) {
      throw format.invalid(line, 'content after the end record');
    }
    const record = format.parse(next.text, line);
    if (!headerSeen) {
      if (record.type !== 'header') {
        throw format.invalid(line, 'the first record must be the header');
      }
      headerSeen = true;
    } else if (record.type === 'header') {
      throw format.invalid(line, 'a second header');
    }
    ended = record.type === 'end';
    yield { line, record };
  }
  if (!headerSeen) {
    throw format.invalid(line, 'the bundle is empty');
  }
  if (!ended) {
    throw format.invalid(line, 'the bundle is truncated (no end record)');
  }
}

export type NumberedRecord = { line: number; record: BundleRecord };

const TRANSFER_FORMAT: NdjsonFormat<BundleRecord> = {
  parse: parseRecord,
  invalid: (line, message) => new BundleFormatError(line, message),
};

/** Reads a transfer bundle (`shapio export`/`import`) record by record, header first and `end` last. */
export const readBundle = (input: Readable): AsyncGenerator<NumberedRecord> =>
  readFramedNdjson(input, TRANSFER_FORMAT);

import { redactRecord } from "./redact.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogSink {
  write(chunk: string): unknown;
}

export type LogFields = Record<string, unknown>;

export interface Logger {
  readonly level: LogLevel;
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

export interface LoggerOptions {
  readonly level: LogLevel;
  readonly sink?: LogSink;
  readonly now?: () => Date;
}

/**
 * Creates a structured JSON-lines logger. Every record goes to stderr (or the
 * injected sink); request bodies, headers and tokens are never passed here.
 */
export function createLogger(options: LoggerOptions): Logger {
  const threshold = LEVEL_ORDER[options.level];
  const sink = options.sink ?? process.stderr;
  const now = options.now ?? (() => new Date());

  const emit = (level: LogLevel, message: string, fields?: LogFields): void => {
    if (LEVEL_ORDER[level] < threshold) return;

    const record: Record<string, unknown> = {
      time: now().toISOString(),
      level,
      msg: message,
    };
    if (fields !== undefined) record.data = redactRecord(fields);

    try {
      sink.write(`${JSON.stringify(record)}\n`);
    } catch {
      // Logging must never take the process down.
    }
  };

  return {
    level: options.level,
    debug: (message, fields) => emit("debug", message, fields),
    info: (message, fields) => emit("info", message, fields),
    warn: (message, fields) => emit("warn", message, fields),
    error: (message, fields) => emit("error", message, fields),
  };
}

export function createSilentLogger(): Logger {
  return createLogger({ level: "error", sink: { write: () => true } });
}

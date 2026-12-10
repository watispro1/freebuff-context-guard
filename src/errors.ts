/**
 * A price value is not a usable number. */
/**
 * Typed errors. Normal eviction paths never throw: eviction is reported, not
 * raised. These errors are for invalid configuration and invalid state only.
 */

/** Base class for every error thrown by this package. */
export class ContextGuardError extends Error {
  /** Stable machine-readable error code. */
  readonly code: string;

  constructor(message: string, code: string, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions | undefined);
    this.name = new.target.name;
    this.code = code;
  }
}

/** A budget or limit is not a usable number. */
export class InvalidBudgetError extends ContextGuardError {
  constructor(message: string) {
    super(message, "ERR_INVALID_BUDGET");
  }
}

/** An item input is missing required data or has an invalid shape. */
export class InvalidItemError extends ContextGuardError {
  constructor(message: string) {
    super(message, "ERR_INVALID_ITEM");
  }
}

/** A strategy name is not registered. */
export class UnknownStrategyError extends ContextGuardError {
  /** The names that are registered. */
  readonly available: readonly string[];

  constructor(name: string, available: readonly string[]) {
    super(`Unknown strategy "${name}". Available: ${available.join(", ") || "(none)"}.`, "ERR_UNKNOWN_STRATEGY");
    this.available = available;
  }
}

/** A strategy is invalid, for example missing a `name` or returning NaN. */
export class StrategyConfigurationError extends ContextGuardError {
  constructor(message: string) {
    super(message, "ERR_STRATEGY_CONFIG");
  }
}

/** Serialized state is not valid JSON or has an invalid shape. */
export class StateParseError extends ContextGuardError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, "ERR_STATE_PARSE", options);
  }
}

/** Serialized state version cannot be migrated. */
export class StateMigrationError extends ContextGuardError {
  constructor(message: string) {
    super(message, "ERR_STATE_MIGRATION");
  }
}

/** An input transcript could not be ingested. */
export class IngestError extends ContextGuardError {
  /** 1-based line number for JSONL inputs, otherwise `0`. */
  readonly line: number;

  constructor(message: string, line = 0, options?: { cause?: unknown }) {
    super(line > 0 ? `Line ${line}: ${message}` : message, "ERR_INGEST", options);
    this.line = line;
  }
}

/** A price value is not a usable number. */
export class InvalidPriceError extends ContextGuardError {
  constructor(message: string) {
    super(message, "ERR_INVALID_PRICE");
  }
}

/** CLI usage error, for example a missing flag value or unknown flag. */
export class CliUsageError extends ContextGuardError {
  constructor(message: string, code = "ERR_CLI_USAGE") {
    super(message, code);
  }
}

/** A CLI configuration file is missing, unreadable or invalid. */
export class CliConfigError extends CliUsageError {
  /** Config source, usually the file path. */
  readonly source: string;

  constructor(message: string, source: string) {
    super(`${source}: ${message}`, "ERR_CLI_CONFIG");
    this.source = source;
  }
}

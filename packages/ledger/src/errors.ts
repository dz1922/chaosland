export class LedgerValidationError extends Error {
  readonly code: string;
  readonly field: string;

  constructor(message: string, code = "LEDGER_VALIDATION_ERROR", field = "") {
    super(message);
    this.name = "LedgerValidationError";
    this.code = code;
    this.field = field;
  }
}

export type LedgerMaintenanceErrorCode =
  | "LEDGER_BUSY"
  | "WAL_CHECKPOINT_BUSY"
  | "INVALID_BACKUP_DIR"
  | "INVALID_BACKUP_PATH"
  | "SAME_FILE_PATH"
  | "SCREENSHOTS_DIR_REQUIRED"
  | "INVALID_SCREENSHOTS_DIR"
  | "PATH_TRAVERSAL"
  | "BACKUP_NOT_FOUND"
  | "INVALID_BACKUP"
  | "INVALID_BACKUP_META"
  | "BACKUP_CHECKSUM_MISMATCH"
  | "INTEGRITY_CHECK_FAILED"
  | "INVALID_SQLITE_FILE"
  | "UNINITIALIZED_LEDGER"
  | "MISSING_SCHEMA_MIGRATION"
  | "EMPTY_SCHEMA_MIGRATION"
  | "INVALID_SCHEMA_MIGRATION"
  | "UNKNOWN_MIGRATION_VERSION"
  | "MIGRATION_CHECKSUM_MISMATCH"
  | "MISSING_CORE_TABLES"
  | "INVALID_TABLE_SCHEMA"
  | "ROLLBACK_VERSION_MISMATCH";

export class LedgerMaintenanceError extends LedgerValidationError {
  override readonly code: LedgerMaintenanceErrorCode;

  constructor(code: LedgerMaintenanceErrorCode, message: string, field = "") {
    super(message, code, field);
    this.name = "LedgerMaintenanceError";
    this.code = code;
  }
}

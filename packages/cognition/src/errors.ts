export type CognitionErrorCode =
  | "INVALID_INSTRUMENT"
  | "INVALID_NOTE_PATH"
  | "PATH_ESCAPE"
  | "INVALID_THESIS"
  | "INVALID_PATCH"
  | "INVALID_DATE"
  | "CLOCK_SKEW"
  | "INVALID_QUERY"
  | "NOTE_NOT_FOUND"
  | "REVISION_NOT_FOUND"
  | "PROPOSAL_NOT_FOUND"
  | "PROPOSAL_EXPIRED"
  | "NAME_CONFLICT"
  | "STALE_BASE_REVISION";

/**
 * Errors surfaced from the cognition package. `message` is plain Chinese for ordinary users
 * (no technical words such as file formats or version-control names); `code` is for programs.
 */
export class CognitionError extends Error {
  readonly code: CognitionErrorCode;

  constructor(code: CognitionErrorCode, message: string) {
    super(message);
    this.name = "CognitionError";
    this.code = code;
  }
}

export { type DiffLine, diffLines, type LineDiffSummary, summarizeDiff } from "./diff.js";
export { CognitionError, type CognitionErrorCode } from "./errors.js";
export {
  archivedThesisPath,
  canonicalInstrument,
  INDEX_DIR_NAME,
  instrumentFromPath,
  isArchivedPath,
  NOTES_LAYOUT,
  type NoteKind,
  normalizeNotePath,
  noteKind,
  resolveNoteFile,
  STATE_DIR_NAME,
  thesisPath,
} from "./paths.js";
export {
  applyNotePatch,
  type CreateProposalInput,
  createNoteProposal,
  createProposalApprovals,
  type FrontmatterPatchSet,
  type NotePatch,
  type NoteProposal,
  type ProposalApprovals,
  ProposalStore,
  parseNotePatch,
} from "./proposals.js";
export { type ListDueReviewsInput, listDueReviews, type ReviewReminder, type ReviewReminderState } from "./review.js";
export { collectLiveNotes, type LiveNote, listNoteFilesOnDisk } from "./scan.js";
export {
  type NoteSearchHit,
  type NoteSearchOptions,
  type NoteSearchResult,
  NotesSearchIndex,
  type NotesSearchIndexOptions,
  SEARCH_INDEX_FILE_NAME,
} from "./search.js";
export {
  type NoteDiff,
  type NoteRevisionLookup,
  NoteStore,
  type NoteStoreOptions,
  type SaveNoteInput,
  type SaveNoteResult,
  type SaveSource,
  type SaveStep,
  type StartupCheckReport,
} from "./store.js";
export {
  isCalendarDate,
  type LineSpan,
  type ParsedThesis,
  parseThesis,
  serializeField,
  serializeThesis,
  splitLines,
  THESIS_FIELD_KEYS,
  THESIS_STATUSES,
  type ThesisFieldKey,
  type ThesisFrontmatter,
  type ThesisParseResult,
  type ThesisSection,
  type ThesisStatus,
} from "./thesis.js";
export {
  COGNITION_TOOL_NAMES,
  type CognitionToolName,
  type CognitionToolsOptions,
  createCognitionMcpTools,
  describeThesisRevision,
} from "./tools.js";
export { type NoteRef, noteUri, parseNoteUri } from "./uri.js";

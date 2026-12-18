export { type DiffLine, diffLines, type LineDiffSummary, summarizeDiff } from "./diff.js";
export { CognitionError, type CognitionErrorCode } from "./errors.js";
export {
  archivedThesisPath,
  canonicalCaseOf,
  canonicalInstrument,
  INDEX_DIR_NAME,
  instrumentFromPath,
  isArchivedPath,
  NOTES_LAYOUT,
  type NoteKind,
  normalizeNotePath,
  noteKind,
  type PhysicalLookup,
  physicalLookup,
  resolveNoteFile,
  STATE_DIR_NAME,
  thesisPath,
} from "./paths.js";
export {
  applyNotePatch,
  type CreateProposalInput,
  createNoteProposal,
  createProposalApprovals,
  DEFAULT_PROPOSAL_TTL_MS,
  type FrontmatterPatchSet,
  type NotePatch,
  type NoteProposal,
  type ProposalApprovals,
  ProposalStore,
  parseNotePatch,
} from "./proposals.js";
export { type ListDueReviewsInput, listDueReviews, type ReviewReminder, type ReviewReminderState } from "./review.js";
export { type CaseVariant, collectLiveNotes, type LiveNote, listCaseVariantsOnDisk, listNoteFilesOnDisk } from "./scan.js";
export {
  type NoteSearchFallback,
  type NoteSearchHit,
  type NoteSearchOptions,
  type NoteSearchResult,
  NotesSearchIndex,
  type NotesSearchIndexOptions,
  NotesSearchIndexWriter,
  SEARCH_INDEX_FILE_NAME,
} from "./search.js";
export {
  type ArchiveStep,
  type CaseFix,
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

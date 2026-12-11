import { type FileLists, formatFileLists } from "./file-ops.js";
import type { Observation, Reflection } from "./types.js";

const CONTEXT_USAGE_INSTRUCTIONS = `These are condensed memories from earlier in this session.

- Reflections: stable, long-lived facts about the user, project, decisions, and constraints. New reflection lines may include ids in brackets.
- Observations: timestamped events from the conversation history, in chronological order. Observation lines include ids in brackets.

Treat these as past records. When entries conflict, the most recent observation reflects the latest known state. Work that prior observations describe as completed should not be redone unless the user explicitly asks to revisit it.

When exact source context is needed for precision or traceability, use the recall tool with the relevant observation or reflection id. This is especially useful when a reflection materially affects a decision or is too compressed to continue confidently. Do not use recall as broad search or inject raw source unless it is needed.`;

export function observationToSummaryLine(observation: Observation): string {
	return `[${observation.id}] ${observation.timestamp} [${observation.relevance}] ${observation.content}`;
}

export function reflectionToSummaryLine(reflection: Reflection): string {
	if (reflection.timestamp) return `[${reflection.id}] ${reflection.timestamp} ${reflection.content}`;
	return `[${reflection.id}] ${reflection.content}`;
}

export type RenderSummaryOptions = {
	/**
	 * Estimated token budget for the rendered summary. Observations are
	 * guaranteed at least half of it (newest first); reflections take the rest
	 * (newest first), and whatever either side leaves unused goes to the other.
	 * Omitted records stay in the session ledger and remain visible through
	 * `/amnesia:view full`.
	 */
	maxTokens?: number;
	/**
	 * Files read and modified so far (Pi's compaction details shape). Rendered
	 * after the memory records in Pi's `<read-files>`/`<modified-files>` format.
	 * With a budget they get at most `SUMMARY_FILES_MAX_SHARE` of it (modified
	 * files first) and are taken off the top, so the summary stays within
	 * `maxTokens`; files that do not fit are counted in a trailing note.
	 */
	files?: FileLists;
};

/** Largest share of the summary budget the file lists may take. */
export const SUMMARY_FILES_MAX_SHARE = 0.2;

/** Share of the summary budget reserved for observations before reflections are allocated. */
export const SUMMARY_OBSERVATIONS_MIN_SHARE = 0.5;

export type RenderedSummary = {
	text: string;
	reflections: Reflection[];
	observations: Observation[];
	omittedReflections: number;
	omittedObservations: number;
	/** File lists actually rendered (a subset of `options.files` when the budget is tight). */
	files?: FileLists;
	omittedFiles?: number;
};

function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/** Newest-first selection of records whose rendered lines fit `budget`, returned in original order. */
function selectWithinBudget<T>(
	records: T[],
	line: (record: T) => string,
	budget: number,
): { kept: T[]; tokens: number } {
	const keptIndexes: number[] = [];
	let tokens = 0;
	for (let i = records.length - 1; i >= 0; i--) {
		const cost = estimateTokens(line(records[i])) + 1;
		// Skip a record that does not fit instead of stopping: a single long
		// newest record must not hide shorter older ones that still fit.
		if (tokens + cost > budget) continue;
		tokens += cost;
		keptIndexes.push(i);
	}
	keptIndexes.reverse();
	return { kept: keptIndexes.map((i) => records[i]), tokens };
}

type FileSelection = { files: FileLists; omitted: number; silent?: boolean };

const FILES_SECTION_TOKENS = 12;
const FILES_NOTE_TOKENS = 14;

/** Modified files first, then read-only; each kept file costs its line, skipped files are counted. */
function selectFilesWithinBudget(files: FileLists, budget: number | undefined): FileSelection {
	const total = files.readFiles.length + files.modifiedFiles.length;
	if (budget === undefined) return { files, omitted: 0 };
	// Too small for even the omission note: render nothing, not an unbudgeted note.
	if (budget < FILES_NOTE_TOKENS) return { files: { readFiles: [], modifiedFiles: [] }, omitted: total, silent: true };
	let remaining = budget - FILES_NOTE_TOKENS;
	const pick = (list: string[]): string[] => {
		const kept: string[] = [];
		let opened = false;
		for (const file of list) {
			const cost = estimateTokens(file) + 1 + (opened ? 0 : FILES_SECTION_TOKENS);
			if (cost > remaining) continue;
			remaining -= cost;
			opened = true;
			kept.push(file);
		}
		return kept;
	};
	const modifiedFiles = pick(files.modifiedFiles);
	const readFiles = pick(files.readFiles);
	return { files: { readFiles, modifiedFiles }, omitted: total - readFiles.length - modifiedFiles.length };
}

/** "older " when the kept records are exactly the newest ones, so the omitted are all older; else "". */
function omittedQualifier<T>(all: T[], kept: T[]): string {
	if (kept.length === 0) return "";
	const tail = all.slice(all.length - kept.length);
	return tail.every((record, i) => record === kept[i]) ? "older " : "";
}

function renderFiles(selection: FileSelection): string {
	if (selection.silent) return "";
	const text = formatFileLists(selection.files.readFiles, selection.files.modifiedFiles);
	if (selection.omitted === 0) return text;
	const note = `(${selection.omitted} more file${selection.omitted === 1 ? "" : "s"} omitted to fit the summary budget.)`;
	return text ? `${text}\n\n${note}` : note;
}

type BudgetedSummarySelection = {
	reflections: Reflection[];
	observations: Observation[];
	fileSelection?: FileSelection;
	filesText: string;
};

function hasPositiveBudget(maxTokens: number | undefined): maxTokens is number {
	return maxTokens !== undefined && Number.isFinite(maxTokens) && maxTokens > 0;
}

function selectSummaryRecords(
	reflections: Reflection[],
	observations: Observation[],
	wantedFiles: FileLists | undefined,
	maxTokens: number | undefined,
): BudgetedSummarySelection {
	if (!hasPositiveBudget(maxTokens)) {
		const fileSelection = wantedFiles ? { files: wantedFiles, omitted: 0 } : undefined;
		return {
			reflections,
			observations,
			fileSelection,
			filesText: fileSelection ? renderFiles(fileSelection) : "",
		};
	}

	const fixed =
		estimateTokens(CONTEXT_USAGE_INSTRUCTIONS) + estimateTokens("## Reflections\n## Observations\n\n\n\n") + 40;
	let budget = Math.max(0, maxTokens - fixed);
	let fileSelection: FileSelection | undefined;
	let filesText = "";
	if (wantedFiles) {
		fileSelection = selectFilesWithinBudget(wantedFiles, Math.floor(budget * SUMMARY_FILES_MAX_SHARE));
		filesText = renderFiles(fileSelection);
		if (filesText) budget = Math.max(0, budget - estimateTokens(filesText) - 1);
	}
	// Observations are the chronological record and must not be crowded out
	// by verbose reflections: reserve them a share first, give reflections
	// the remainder, then let observations reclaim whatever reflections left.
	const reserved = selectWithinBudget(
		observations,
		observationToSummaryLine,
		Math.floor(budget * SUMMARY_OBSERVATIONS_MIN_SHARE),
	);
	const pickedReflections = selectWithinBudget(reflections, reflectionToSummaryLine, budget - reserved.tokens);
	const keptObservations = selectWithinBudget(
		observations,
		observationToSummaryLine,
		budget - pickedReflections.tokens,
	).kept;

	return { reflections: pickedReflections.kept, observations: keptObservations, fileSelection, filesText };
}

function formatOmittedRecordCount<T>(all: T[], kept: T[], singular: string): string | undefined {
	const count = all.length - kept.length;
	if (count <= 0) return undefined;
	return `${count} ${omittedQualifier(all, kept)}${singular}${count === 1 ? "" : "s"}`;
}

function formatOmittedSummaryNote(
	reflections: Reflection[],
	keptReflections: Reflection[],
	observations: Observation[],
	keptObservations: Observation[],
): string | undefined {
	// "older" is only true when every omitted record predates every kept one;
	// a skipped long newest record leaves older ones in the summary.
	const omitted = [
		formatOmittedRecordCount(reflections, keptReflections, "reflection"),
		formatOmittedRecordCount(observations, keptObservations, "observation"),
	].filter((part): part is string => part !== undefined);
	if (omitted.length === 0) return undefined;
	return `(${omitted.join(" and ")} omitted to fit the summary budget; they remain in the session memory ledger, see /amnesia:view full.)`;
}

function assembleSummaryText(
	reflections: Reflection[],
	observations: Observation[],
	selected: BudgetedSummarySelection,
): string {
	const parts: string[] = [CONTEXT_USAGE_INSTRUCTIONS];
	if (selected.reflections.length > 0) {
		parts.push(`## Reflections\n${selected.reflections.map(reflectionToSummaryLine).join("\n")}`);
	}
	if (selected.observations.length > 0) {
		parts.push(`## Observations\n${selected.observations.map(observationToSummaryLine).join("\n")}`);
	}
	if (selected.filesText) parts.push(selected.filesText);
	const omittedNote = formatOmittedSummaryNote(reflections, selected.reflections, observations, selected.observations);
	if (omittedNote) parts.push(omittedNote);
	return parts.join("\n\n");
}

export function renderSummaryWithBudget(
	reflections: Reflection[],
	observations: Observation[],
	options: RenderSummaryOptions = {},
): RenderedSummary {
	if (reflections.length === 0 && observations.length === 0) {
		return { text: "", reflections: [], observations: [], omittedReflections: 0, omittedObservations: 0 };
	}

	const wantedFiles =
		options.files && options.files.readFiles.length + options.files.modifiedFiles.length > 0
			? options.files
			: undefined;
	const selected = selectSummaryRecords(reflections, observations, wantedFiles, options.maxTokens);

	return {
		text: assembleSummaryText(reflections, observations, selected),
		reflections: selected.reflections,
		observations: selected.observations,
		omittedReflections: reflections.length - selected.reflections.length,
		omittedObservations: observations.length - selected.observations.length,
		...(selected.fileSelection
			? { files: selected.fileSelection.files, omittedFiles: selected.fileSelection.omitted }
			: {}),
	};
}

export function renderSummary(
	reflections: Reflection[],
	observations: Observation[],
	options: RenderSummaryOptions = {},
): string {
	return renderSummaryWithBudget(reflections, observations, options).text;
}

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
	ObservationDetails,
	RecallSourceEntryDetails,
	RecallToolDetails,
	RecallToolStatus,
	ReflectionDetails,
} from "./recall.js";

const TUI_TYPE_WIDTH = 15;
const TUI_META_WIDTH = 31;

function isObservationOnly(details: RecallToolDetails): boolean {
	return details.reflections.length === 0 && details.unavailableSupportingObservations.length === 0;
}

function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
	return `${n.toLocaleString()} ${n === 1 ? singular : pluralForm}`;
}

function sourceEntriesFromDetails(details: RecallToolDetails): RecallSourceEntryDetails[] {
	if (!isObservationOnly(details)) return details.sourceEntries;
	return details.matches.flatMap((match) => match.sourceEntries ?? []);
}

function tokenSummary(tokens: number): string {
	return `~${tokens.toLocaleString()} ${tokens === 1 ? "token" : "tokens"}`;
}

function isFailureStatus(status: RecallToolStatus): boolean {
	return status === "invalid_id" || status === "not_found";
}

function observationCountForHeader(details: RecallToolDetails): number {
	return isObservationOnly(details) ? details.matches.length : details.observations.length;
}

export function formatRecallHeaderForTui(details: RecallToolDetails): string {
	if (isFailureStatus(details.status)) return "× failure";
	const parts = ["✓ success"];
	if (details.reflections.length > 0) parts.push(plural(details.reflections.length, "reflection"));
	const observations = observationCountForHeader(details);
	if (observations > 0) parts.push(plural(observations, "observation"));
	const sources = sourceEntriesFromDetails(details);
	if (sources.length > 0) parts.push(plural(sources.length, "source"));
	const tokens = sources.reduce((sum, source) => sum + source.tokens, 0);
	if (tokens > 0) parts.push(tokenSummary(tokens));
	if (details.partial && details.status !== "ok") parts.push(details.status.replace(/_/g, " "));
	return parts.join(" · ");
}

function alignedRow(type: string, meta: string, text: string): string {
	return `${type.padEnd(TUI_TYPE_WIDTH)} ${meta.padEnd(TUI_META_WIDTH)} ${text}`.trimEnd();
}

function sourceTag(source: RecallSourceEntryDetails): string {
	const origin = source.origin.trim().toLowerCase();
	if (origin === "user") return "user";
	if (origin === "assistant") return "assistant";
	if (origin.startsWith("tool result")) return "tool";
	if (origin.startsWith("custom message")) return "custom";
	if (origin.startsWith("branch summary")) return "summary";
	return origin.split(/[^a-z0-9]+/).find(Boolean) ?? "entry";
}

function sourceMetadataLine(source: RecallSourceEntryDetails): string {
	return alignedRow("✓ source", `${source.timestamp} [${sourceTag(source)}]`, tokenSummary(source.tokens));
}

function observationLine(observation: ObservationDetails): string {
	const status = observation.status === "dropped" ? " dropped" : "";
	return alignedRow(
		"✓ observation",
		`${observation.timestamp} [${observation.relevance}]${status}`,
		observation.content,
	);
}

function reflectionLine(reflection: ReflectionDetails): string {
	const meta = reflection.status === "superseded" ? "[superseded]" : "";
	return alignedRow("✓ reflection", meta, reflection.content);
}

function noteLine(kind: string, text: string): string {
	return alignedRow("• note", `[${kind}]`, text);
}

function indentContent(content: string): string {
	return content
		.split("\n")
		.map((line) => `    ${line}`)
		.join("\n");
}

function pushSourceLines(lines: string[], sources: RecallSourceEntryDetails[], expanded: boolean): void {
	for (const source of sources) {
		lines.push(sourceMetadataLine(source));
		if (expanded && source.content) {
			lines.push(indentContent(source.content));
			lines.push("");
		}
	}
}

function memoryRows(details: RecallToolDetails): string[] {
	if (isObservationOnly(details)) return details.matches.map((match) => observationLine(match.observation));
	return [
		...details.reflections.map((reflection) => reflectionLine(reflection)),
		...details.observations.map((observation) => observationLine(observation.observation)),
	];
}

function failureNoteLine(details: RecallToolDetails): string | undefined {
	if (details.status === "invalid_id") {
		return noteLine("invalid id", `memory ids must be 12 lowercase hex characters; received ${details.memoryId}`);
	}
	if (details.status === "not_found") {
		return noteLine(
			"not found",
			`no observation or reflection with id ${details.memoryId} was found on the current branch`,
		);
	}
	return undefined;
}

function hasAnyMemoryMatch(details: RecallToolDetails): boolean {
	return details.reflections.length > 0 || details.observations.length > 0 || details.matches.length > 0;
}

function missingEvidenceNotes(details: RecallToolDetails, sources: RecallSourceEntryDetails[]): string[] {
	const notes: string[] = [];
	if (details.unavailableSupportingObservations.length > 0) {
		notes.push(
			noteLine(
				"missing support",
				details.unavailableSupportingObservations.map((item) => item.observationId).join(", "),
			),
		);
	}
	if (details.missingSourceEntryIds.length > 0) {
		notes.push(noteLine("missing source", details.missingSourceEntryIds.join(", ")));
	}
	if (details.nonSourceEntryIds.length > 0) notes.push(noteLine("non-source", details.nonSourceEntryIds.join(", ")));
	if (sources.length === 0 && hasAnyMemoryMatch(details)) {
		notes.push(noteLine("unavailable evidence", "no source entries are available for this memory id"));
	}
	return notes;
}

function supersededNoteRows(details: RecallToolDetails): string[] {
	const superseded = details.reflections.filter((reflection) => reflection.status === "superseded");
	if (superseded.length === 0) return [];
	const described = superseded.map((reflection) =>
		reflection.replacedById ? `replaced by ${reflection.replacedById}` : "retracted",
	);
	return [noteLine("superseded", described.join(", "))];
}

function noteRows(details: RecallToolDetails, sources: RecallSourceEntryDetails[]): string[] {
	const failure = failureNoteLine(details);
	if (failure) return [failure];
	const notes: string[] = [];
	if (details.collision) notes.push(noteLine("id collision", `multiple memory items share ${details.memoryId}`));
	if (details.observations.some((match) => match.observation.status === "dropped")) {
		notes.push(noteLine("dropped", "one or more observations are dropped from active memory but remain recallable"));
	}
	notes.push(...supersededNoteRows(details));
	notes.push(...missingEvidenceNotes(details, sources));
	return notes;
}

function fallbackResultText(content: AgentToolResult<RecallToolDetails>["content"]): string {
	const text = content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
	return text || "recall";
}

function appendSection(lines: string[], section: string[]): void {
	if (section.length === 0) return;
	if (lines.length > 0) lines.push("");
	lines.push(...section);
}

export function formatRecallResultForTui(
	result: AgentToolResult<RecallToolDetails | undefined>,
	expanded: boolean,
): string {
	const details = result.details;
	if (!details) return fallbackResultText(result.content);
	const sources = sourceEntriesFromDetails(details);
	const lines: string[] = [];
	appendSection(lines, memoryRows(details));
	appendSection(lines, noteRows(details, sources));
	if (lines.length > 0 && sources.length > 0) lines.push("");
	pushSourceLines(lines, sources, expanded);
	if (!expanded && sources.some((source) => source.content)) lines.push("", "(Ctrl+O to expand)");
	return lines.join("\n").trimEnd();
}

export function formatRecallCallForTui(id: string | undefined, query?: string): string {
	return `recall ${query === undefined ? (id ?? "...") : JSON.stringify(query)}`;
}

export function formatRecallRenderedResultForTui(
	result: AgentToolResult<RecallToolDetails | undefined>,
	expanded: boolean,
): string {
	const body = formatRecallResultForTui(result, expanded);
	const header = result.details ? formatRecallHeaderForTui(result.details) : undefined;
	if (header && body) return `\n${header}\n\n${body}`;
	if (header) return `\n${header}`;
	return body ? `\n${body}` : "";
}

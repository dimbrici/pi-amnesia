import { describe, expect, it } from "vitest";

import { rankRelatedReflections } from "../src/session-ledger/index.js";
import { observation, reflection } from "./fixtures/session.js";

describe("keyword/subject reflection lookup (D-16, D-23)", () => {
	it("returns empty when reflections, observations, or limit are empty", () => {
		const ref = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "Database uses Postgres 16." });
		const obs = observation("aaaaaaaaaaaa", { content: "Switched database to Postgres 16." });
		expect(rankRelatedReflections([], [obs])).toEqual([]);
		expect(rankRelatedReflections([ref], [])).toEqual([]);
		expect(rankRelatedReflections([ref], [obs], 0)).toEqual([]);
	});

	it("matches reflections by shared path/identifier anchors and boosts them above plain word overlap", () => {
		const pathMatch = reflection("111111111111", ["aaaaaaaaaaaa"], {
			content: "src/hooks/compaction-hook.ts retains unobserved tail entries.",
		});
		const wordMatch = reflection("222222222222", ["aaaaaaaaaaaa"], {
			content: "Compaction retains unobserved tail entries safely.",
		});
		const unrelated = reflection("333333333333", ["aaaaaaaaaaaa"], {
			content: "Frontend theme uses dark slate palette.",
		});
		const obs = observation("bbbbbbbbbbbb", {
			content: "Updated src/hooks/compaction-hook.ts so compaction retains tail entries.",
		});

		const ranked = rankRelatedReflections([pathMatch, wordMatch, unrelated], [obs]);

		expect(ranked.map((r) => r.id)).toEqual(["111111111111", "222222222222"]);
	});

	it("ignores stopwords and single weak word matches without an anchor", () => {
		const weakMatch = reflection("111111111111", ["aaaaaaaaaaaa"], {
			content: "User prefers deployment checklists before release.",
		});
		const strongMatch = reflection("222222222222", ["aaaaaaaaaaaa"], {
			content: "Production database runs on Postgres in eu-west-3.",
		});
		const obs = observation("bbbbbbbbbbbb", {
			content: "User switched production database to Postgres after release.",
		});

		const ranked = rankRelatedReflections([weakMatch, strongMatch], [obs]);

		expect(ranked.map((r) => r.id)).toEqual(["222222222222"]);
	});

	it("breaks ties newest-first and honors limit", () => {
		const older = reflection("111111111111", ["aaaaaaaaaaaa"], { content: "Cache backend uses Redis cluster." });
		const newer = reflection("222222222222", ["aaaaaaaaaaaa"], { content: "Redis cluster uses TLS auth." });
		const obs = observation("bbbbbbbbbbbb", { content: "Redis cluster restarted." });

		expect(rankRelatedReflections([older, newer], [obs], 1).map((r) => r.id)).toEqual(["222222222222"]);
	});
});

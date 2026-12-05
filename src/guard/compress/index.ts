// @ts-nocheck -- ported untyped from yet-another-harness PR #16 (context-guard); behaviour is pinned by tests/guard-*.test.ts. Typing it is a follow-up.
/** Compressor per content kind (see ../router.ts). Each is pure and deterministic. */
import { compress as code } from "./code.js";
import { compress as json } from "./json.js";
import { compress as listing } from "./listing.js";
import { compress as log } from "./log.js";

export const COMPRESSORS = { code, json, listing, log };

// @ts-nocheck -- ported untyped from yet-another-harness PR #16 (context-guard); behaviour is pinned by tests/guard-*.test.ts. Typing it is a follow-up.
/**
 * In-memory store for compressed tool output and tool-call arguments.
 *   - Originals are keyed by id (the hash of the original text). Retrieval needs only the id.
 *   - Forms are the text a message shows instead of the original. They are keyed by scope and id:
 *     "out" for tool output, "arg" for tool-call arguments, so one text can have a different
 *     form in each role.
 */
import { createHash } from "node:crypto";

/** Stable short id for a piece of text: first 10 hex chars of its sha1. */
export function hashId(text) {
  return createHash("sha1").update(text).digest("hex").slice(0, 10);
}

const DEFAULT_MAX_ORIGINALS = 2_000;

export class Store {
  #originals = new Map();
  #forms = new Map();
  /** scope -> texts that are a form in that scope, to recognise an already-applied form. */
  #formTexts = new Map();
  #maxOriginals;
  /** Successful recall calls, for the request-guard log. */
  retrievals = 0;

  constructor({ maxOriginals = DEFAULT_MAX_ORIGINALS } = {}) {
    this.#maxOriginals = maxOriginals;
  }

  /** The original text for an id, or undefined once it was dropped (or never stored). */
  original(id) {
    return this.#originals.get(id);
  }

  /** The form stored for an id in a scope: `{ compressed, collapsed }`, or undefined. */
  form(scope, id) {
    return this.#forms.get(`${scope}:${id}`);
  }

  /** True when `text` is itself a form stored in `scope`, so it must not be compressed again. */
  isForm(scope, text) {
    return this.#formTexts.get(scope)?.has(text) ?? false;
  }

  /**
   * Records `original` and its form for `scope`. Forms are kept forever, so the sticky form
   * survives. Only the `maxOriginals` most recent originals are kept; the oldest lose their
   * original and retrieval falls back to the session's branch texts.
   */
  remember(scope, original, compressed, collapsed = false) {
    const id = hashId(original);
    this.#originals.delete(id);
    this.#originals.set(id, original);
    while (this.#originals.size > this.#maxOriginals) {
      const [oldest] = this.#originals.keys();
      this.#originals.delete(oldest);
    }
    this.#forms.set(`${scope}:${id}`, { compressed, collapsed });
    let texts = this.#formTexts.get(scope);
    if (!texts) {
      texts = new Set();
      this.#formTexts.set(scope, texts);
    }
    texts.add(compressed);
  }
}

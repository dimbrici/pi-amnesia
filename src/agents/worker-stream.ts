import type { AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple as compatStreamSimple } from "@earendil-works/pi-ai/compat";

export type WorkerStreamSimple = (
	model: Model<any>,
	context: Context,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

/**
 * Duck-typed subset of Pi's extension ModelRegistry.
 *
 * `streamSimple` is the host-composed path (Pi #8964). Until that lands on the
 * facade, `getRegisteredProviderConfig` exposes each `registerProvider`
 * `streamSimple` handler by provider id. Use only the model's exact provider
 * and require matching API metadata as a consistency check.
 */
export type StreamableModelRegistry = {
	streamSimple?: WorkerStreamSimple;
	getRegisteredProviderConfig?: (providerId: string) =>
		| {
				api?: string;
				streamSimple?: WorkerStreamSimple;
		  }
		| undefined;
};

function resolveRegisteredProviderStream(
	model: Model<any>,
	modelRegistry?: StreamableModelRegistry | null,
): WorkerStreamSimple | undefined {
	if (!modelRegistry?.getRegisteredProviderConfig) return undefined;
	try {
		const config = modelRegistry.getRegisteredProviderConfig(model.provider);
		if (config && config.api === model.api && typeof config.streamSimple === "function") {
			return config.streamSimple;
		}
	} catch {
		// Incomplete host/test doubles still use the built-in compat dispatcher.
	}
	return undefined;
}

/**
 * Resolve the stream function background workers must pass to `agentLoop`.
 *
 * Direct `@earendil-works/pi-ai/compat` `streamSimple` only knows built-in API
 * ids. Custom providers (`cursor-sdk`, `cliproxyapi-*`, commandcode, …) live on
 * Pi's composed runtime. Using compat after a successful foreground turn is
 * what crashes Pi with `No API provider registered for api: …` (#30).
 */
export function resolveWorkerStreamSimple(
	model: Model<any>,
	modelRegistry?: StreamableModelRegistry | null,
	override?: WorkerStreamSimple,
): WorkerStreamSimple {
	if (override) return override;

	const registryStream = modelRegistry?.streamSimple;
	if (typeof registryStream === "function") {
		return (nextModel, context, options) => registryStream.call(modelRegistry, nextModel, context, options);
	}

	return resolveRegisteredProviderStream(model, modelRegistry) ?? compatStreamSimple;
}

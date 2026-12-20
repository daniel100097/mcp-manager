import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { createTRPCClient, httpBatchLink, httpLink, isNonJsonSerializable, splitLink, TRPCClientError } from "@trpc/client";
import { createTRPCContext } from "@trpc/tanstack-react-query";
import superjson from "superjson";
import type { AppRouter } from "../../server/router";

export const { TRPCProvider, useTRPC } = createTRPCContext<AppRouter>();

export function signedOut() {
    queryClient.clear();
    window.location.replace("/login");
}

function handleSessionError(error: unknown) {
    if (error instanceof TRPCClientError && error.data?.code === "UNAUTHORIZED") signedOut();
}

export const queryClient = new QueryClient({
    queryCache: new QueryCache({ onError: handleSessionError }),
    mutationCache: new MutationCache({ onError: handleSessionError }),
    defaultOptions: {
        queries: {
            staleTime: 5_000,
            retry: (failures, error) => failures < 2 && !(error instanceof TRPCClientError && error.data?.httpStatus < 500),
        },
    },
});

const http = { url: "/trpc", transformer: superjson };

export const trpcClient = createTRPCClient<AppRouter>({
    links: [
        splitLink({
            // A file upload is a multipart form, which cannot share a JSON batch.
            condition: (op) => isNonJsonSerializable(op.input),
            true: httpLink({
                ...http,
                async fetch(url, init) {
                    const response = await fetch(url, init);
                    if (!response.ok && !response.headers.get("content-type")?.includes("json")) {
                        throw new Error(`Upload failed with HTTP ${response.status}.`);
                    }
                    return response;
                },
            }),
            false: httpBatchLink(http),
        }),
    ],
});

/** Messages per input field from a failed mutation, for a form to show next to each field. */
export function fieldErrors(error: unknown): Record<string, string> {
    if (error instanceof TRPCClientError) return (error.data?.fieldErrors as Record<string, string> | undefined) ?? {};
    return {};
}

/** The message to show for a failed call when no field claims it. */
export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : "Something went wrong.";
}

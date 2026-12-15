import { QueryClient } from "@tanstack/react-query";
import { createTRPCClient, httpBatchLink, TRPCClientError } from "@trpc/client";
import { createTRPCContext } from "@trpc/tanstack-react-query";
import superjson from "superjson";
import type { AppRouter } from "../../server/router";

export const { TRPCProvider, useTRPC } = createTRPCContext<AppRouter>();

export const queryClient = new QueryClient({
    defaultOptions: {
        queries: {
            staleTime: 5_000,
            retry: (failures, error) => failures < 2 && !(error instanceof TRPCClientError && error.data?.httpStatus < 500),
        },
    },
});

export const trpcClient = createTRPCClient<AppRouter>({
    links: [httpBatchLink({ url: "/trpc", transformer: superjson })],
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

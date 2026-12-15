import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { errorMessage, fieldErrors } from "./trpc";

/**
 * What nearly every mutation does when it settles: show the server's message, reload what is on screen, and
 * show an error that no form field claims. Spread into `trpc.x.y.mutationOptions({ ...handlers })`; pass
 * `onSuccess` to do more afterwards (close a dialog, navigate).
 */
export function useActionHandlers<TData = unknown>(options: { onSuccess?: (data: TData) => void; quiet?: boolean } = {}) {
    const queryClient = useQueryClient();

    return {
        onSuccess: async (data: TData) => {
            const message = (data as { message?: unknown } | null | undefined)?.message;
            if (!options.quiet && typeof message === "string") toast.success(message);
            await queryClient.invalidateQueries();
            options.onSuccess?.(data);
        },
        onError: (error: unknown) => {
            if (Object.keys(fieldErrors(error)).length === 0) toast.error(errorMessage(error));
        },
    };
}

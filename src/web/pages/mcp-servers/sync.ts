import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { useActionHandlers } from "@/lib/actions";
import { useTRPC } from "@/lib/trpc";

/** Fetches a server's tool list now. A sync that fails still answers, so its message is shown as an error. */
export function useSyncServer() {
    const trpc = useTRPC();
    const handlers = useActionHandlers({ quiet: true });

    return useMutation(
        trpc.mcpServers.sync.mutationOptions({
            ...handlers,
            onSuccess: async (outcome) => {
                if (outcome.status === "ok") toast.success(outcome.message);
                else toast.error(outcome.message);
                await handlers.onSuccess(outcome);
            },
        }),
    );
}

import { useEffect } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

const CONNECTED = "OAuth account connected and tool sync queued.";

/** What to say for each code the OAuth callback sends back in `oauth_error`. */
const OAUTH_ERRORS: Record<string, string> = {
    missing_state: "Missing OAuth callback state.",
    state_mismatch: "OAuth state mismatch. Please start the connection flow again.",
    expired: "OAuth authorization session expired. Please try again.",
    denied: "OAuth authorization was denied or failed.",
    missing_code: "Missing OAuth authorization code.",
    server_gone: "MCP server no longer exists.",
    configuration_changed: "MCP server OAuth configuration changed during authorization. Please try again.",
    issuer_mismatch: "The OAuth provider that answered is not the one the sign-in started with. Please try again.",
    token_exchange_failed: "OAuth token exchange failed. The server's last sync error has the details.",
};

/**
 * Says how an OAuth sign-in ended. The callback sends the browser back with `?oauth=connected` or
 * `?oauth_error=<code>`, which is removed from the URL once shown so that a reload does not repeat it.
 */
export function useOAuthOutcomeToast() {
    const [searchParams, setSearchParams] = useSearchParams();
    const connected = searchParams.get("oauth") === "connected";
    const errorCode = searchParams.get("oauth_error");

    useEffect(() => {
        if (!connected && errorCode === null) return;

        // The id keeps it to one toast when the effect runs twice.
        if (connected) toast.success(CONNECTED, { id: "oauth-outcome" });
        else toast.error(OAUTH_ERRORS[errorCode ?? ""] ?? "OAuth sign-in failed. Please try again.", { id: "oauth-outcome" });

        setSearchParams(
            (current) => {
                const remaining = new URLSearchParams(current);
                remaining.delete("oauth");
                remaining.delete("oauth_error");
                return remaining;
            },
            { replace: true },
        );
    }, [connected, errorCode, setSearchParams]);
}

import type { ReactNode } from "react";
import { Link } from "react-router";

/** A page's title row: optional breadcrumb back to its list, badges beside the title, actions on the right. */
export function PageHeader({
    title,
    subtitle,
    backTo,
    backLabel,
    badges,
    actions,
}: {
    title: string;
    subtitle?: ReactNode;
    backTo?: string;
    backLabel?: string;
    badges?: ReactNode;
    actions?: ReactNode;
}) {
    return (
        <header className="flex flex-wrap items-start justify-between gap-4">
            {/* React hoists this into the document head, so every page with a header names its browser tab. */}
            <title>{`${title} · mcp-manager`}</title>
            <div className="min-w-0">
                {backTo && (
                    <div className="mb-1 text-sm text-muted-foreground">
                        <Link to={backTo} className="hover:text-foreground hover:underline">
                            {backLabel ?? "Back"}
                        </Link>{" "}
                        / <span className="text-foreground">{title}</span>
                    </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
                    {badges}
                </div>
                {subtitle && <p className="mt-1 text-sm break-words text-muted-foreground">{subtitle}</p>}
            </div>
            {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
        </header>
    );
}

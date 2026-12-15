import type { ReactNode } from "react";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/**
 * A titled section of a page. Children bring their own horizontal padding (`px-5`), so that lists can run
 * edge to edge; pass `className="pb-0"` when the section ends in such a list.
 */
export function SectionCard({
    title,
    description,
    action,
    className,
    children,
}: {
    title?: string;
    description?: ReactNode;
    action?: ReactNode;
    className?: string;
    children: ReactNode;
}) {
    return (
        <Card className={cn("gap-4 py-5", className)}>
            {(title || action) && (
                <CardHeader className="px-5">
                    <CardTitle className="text-base">{title}</CardTitle>
                    {description && <CardDescription>{description}</CardDescription>}
                    {action && <CardAction>{action}</CardAction>}
                </CardHeader>
            )}
            {children}
        </Card>
    );
}

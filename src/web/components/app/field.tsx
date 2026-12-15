import { type ReactNode, useId } from "react";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

/**
 * A labelled form control with its hint and validation message. `children` receives the id to put on the
 * control so the label points at it.
 */
export function Field({
    label,
    hint,
    error,
    required,
    className,
    children,
}: {
    label: string;
    hint?: ReactNode;
    error?: string;
    required?: boolean;
    className?: string;
    children: (id: string) => ReactNode;
}) {
    const id = useId();

    return (
        <div className={cn("grid content-start gap-1.5", className)}>
            <Label htmlFor={id}>
                <span>
                    {label}
                    {required && <span className="text-destructive"> *</span>}
                </span>
            </Label>
            {children(id)}
            {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
            <FieldError message={error} />
        </div>
    );
}

export function FieldError({ message }: { message?: string }) {
    if (!message) return null;
    return (
        <p role="alert" className="text-xs text-destructive">
            {message}
        </p>
    );
}

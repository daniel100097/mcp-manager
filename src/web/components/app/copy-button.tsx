import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";

/** Copies `text`, or what `getText` resolves to, and says so for a moment. */
export function CopyButton({
    text,
    getText,
    label = "Copy",
}: {
    text?: string;
    getText?: () => Promise<string | undefined>;
    label?: string;
}) {
    const [copied, setCopied] = useState(false);

    const copy = async () => {
        const value = text ?? (await getText?.());
        if (!value) return;
        await navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
    };

    return (
        <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={copy}>
            {copied ? <Check className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
            {copied ? "Copied" : label}
        </Button>
    );
}

/** A block of text to copy, such as a config snippet. */
export function CopyableCode({ label, code }: { label?: string; code: string }) {
    return (
        <div className="overflow-hidden rounded-lg border bg-muted/50">
            <div className="flex items-center justify-between gap-2 border-b px-3 py-1">
                <span className="text-xs font-medium text-muted-foreground">{label}</span>
                <CopyButton text={code} />
            </div>
            <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed">{code}</pre>
        </div>
    );
}

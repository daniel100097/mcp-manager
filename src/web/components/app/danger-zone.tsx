import { Button } from "@/components/ui/button";

/** The last card of a detail page: what deleting the record destroys, and the button that asks to do it. */
export function DangerZone({ description, buttonLabel, onAction }: { description: string; buttonLabel: string; onAction: () => void }) {
    return (
        <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-destructive/30 bg-card px-5 py-4">
            <div className="min-w-0">
                <h2 className="text-sm font-semibold text-destructive">Danger zone</h2>
                <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
            </div>
            <Button variant="outline" className="text-destructive hover:text-destructive" onClick={onAction}>
                {buttonLabel}
            </Button>
        </section>
    );
}

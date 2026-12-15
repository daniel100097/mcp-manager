import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, Code2, FolderKanban, Home, KeyRound, Laptop, LogOut, Menu, PauseCircle, Play, Plug, Shield } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useActionHandlers } from "@/lib/actions";
import { useTRPC } from "@/lib/trpc";
import { cn } from "@/lib/utils";

const primaryNav = [
    { to: "/", label: "Home", icon: Home },
    { to: "/machines", label: "Machines", icon: Laptop },
    { to: "/projects", label: "Projects", icon: FolderKanban },
    { to: "/tokens", label: "Tokens", icon: KeyRound },
    { to: "/activity", label: "Activity", icon: Activity },
];

const toolsNav = [
    { to: "/mcp-servers", label: "MCP Servers", icon: Plug },
    { to: "/custom-tools", label: "Custom Tools", icon: Code2 },
    { to: "/credentials", label: "Credentials", icon: Shield },
];

const navRowClass =
    "flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";
const activeNavRowClass = "bg-background font-medium text-foreground shadow-xs ring-1 ring-border";

export function BrandMark() {
    return (
        <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            <svg viewBox="0 0 24 24" fill="none" className="size-4.5" aria-hidden="true">
                <path d="M5 7v5a7 7 0 0 0 14 0V7" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
                <circle cx="12" cy="12" r="2.75" fill="currentColor" />
            </svg>
        </span>
    );
}

function useIsActive() {
    const { pathname } = useLocation();
    return (to: string) => (to === "/" ? pathname === "/" : pathname === to || pathname.startsWith(`${to}/`));
}

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
    const isActive = useIsActive();

    const link = (item: (typeof primaryNav)[number]) => (
        <Link
            key={item.to}
            to={item.to}
            onClick={onNavigate}
            aria-current={isActive(item.to) ? "page" : undefined}
            className={cn(navRowClass, isActive(item.to) && activeNavRowClass)}
        >
            <item.icon className="size-4" />
            {item.label}
        </Link>
    );

    return (
        <nav aria-label="Main navigation" className="flex flex-col gap-1">
            {primaryNav.map(link)}
            <div className="px-2.5 pt-4 pb-1 text-xs font-medium text-muted-foreground">What agents use</div>
            {toolsNav.map(link)}
        </nav>
    );
}

function UserInitial({ name }: { name: string }) {
    return (
        <span
            aria-hidden="true"
            className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted-foreground/20 text-[11px] font-semibold text-foreground"
        >
            {name.trim().charAt(0).toUpperCase() || "?"}
        </span>
    );
}

function AccountLinks({ onNavigate }: { onNavigate?: () => void }) {
    const trpc = useTRPC();
    const queryClient = useQueryClient();
    const isActive = useIsActive();
    const session = useQuery(trpc.auth.session.queryOptions());
    const logout = useMutation(trpc.auth.logout.mutationOptions({ onSuccess: () => queryClient.clear() }));
    const name = session.data?.user?.name ?? "Settings";

    return (
        <div className="flex flex-col gap-1 border-t pt-3">
            <Link
                to="/settings/profile"
                onClick={onNavigate}
                aria-current={isActive("/settings") ? "page" : undefined}
                className={cn(navRowClass, isActive("/settings") && activeNavRowClass)}
            >
                <UserInitial name={name} />
                <span className="truncate">{name}</span>
            </Link>
            <button type="button" onClick={() => logout.mutate()} className={cn(navRowClass, "cursor-pointer text-left")}>
                <LogOut className="size-4" />
                Sign out
            </button>
        </div>
    );
}

/** The brand, and under it how much the account holds. */
function Brand({ onNavigate }: { onNavigate?: () => void }) {
    const trpc = useTRPC();
    const counts = useQuery(trpc.dashboard.counts.queryOptions()).data;
    const subtitle = counts
        ? `${counts.machines} ${counts.machines === 1 ? "machine" : "machines"} · ${counts.mcpServers} ${counts.mcpServers === 1 ? "MCP" : "MCPs"}`
        : "Control plane";

    return (
        <Link to="/" onClick={onNavigate} className="flex min-w-0 items-center gap-2.5 px-1 pb-4">
            <BrandMark />
            <div className="min-w-0">
                <div className="truncate text-sm leading-4 font-semibold">mcp-manager</div>
                <div className="mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</div>
            </div>
        </Link>
    );
}

/** Shown on every page while the account's gateway is paused, with the way to resume it. */
function GatewayPausedBanner() {
    const trpc = useTRPC();
    const session = useQuery(trpc.auth.session.queryOptions());
    const resume = useMutation(trpc.settings.setGatewayPaused.mutationOptions(useActionHandlers()));

    if (!session.data?.user?.gatewayPaused) return null;

    return (
        <div
            role="alert"
            className="border-b border-amber-500/30 bg-amber-50 px-4 py-2.5 text-sm text-amber-950 md:px-10 dark:bg-amber-950/40 dark:text-amber-100"
        >
            <div className="mx-auto flex max-w-[1080px] flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                    <PauseCircle className="size-4 shrink-0 text-amber-700 dark:text-amber-400" />
                    <span>
                        <strong className="font-semibold">Gateway paused:</strong> all agent tool calls and staged uploads are currently
                        blocked.
                    </span>
                </div>
                <Button size="sm" variant="outline" disabled={resume.isPending} onClick={() => resume.mutate({ paused: false })}>
                    <Play className="size-3.5" />
                    {resume.isPending ? "Resuming…" : "Resume gateway"}
                </Button>
            </div>
        </div>
    );
}

/** The signed-in frame: navigation on the left (a drawer on phones) and the page beside it. */
export function AppLayout({ children }: { children: ReactNode }) {
    const [drawerOpen, setDrawerOpen] = useState(false);
    const closeDrawer = () => setDrawerOpen(false);

    // A drawer left open while the window grows past the phone layout would keep the page behind it inert.
    useEffect(() => {
        const desktop = window.matchMedia("(min-width: 768px)");
        const closeOnDesktop = () => desktop.matches && setDrawerOpen(false);
        desktop.addEventListener("change", closeOnDesktop);
        return () => desktop.removeEventListener("change", closeOnDesktop);
    }, []);

    return (
        <div className="flex min-h-svh bg-muted/40">
            <aside className="sticky top-0 hidden h-svh w-60 shrink-0 flex-col justify-between overflow-y-auto border-r bg-sidebar p-3 md:flex">
                <div>
                    <Brand />
                    <NavLinks />
                </div>
                <AccountLinks />
            </aside>

            <div className="flex min-w-0 flex-1 flex-col">
                <header className="sticky top-0 z-30 flex items-center gap-2 border-b bg-background px-2.5 py-2 md:hidden">
                    <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
                        <SheetTrigger asChild>
                            <Button variant="ghost" size="icon" aria-label="Open menu">
                                <Menu className="size-5" />
                            </Button>
                        </SheetTrigger>
                        <SheetContent
                            side="left"
                            aria-describedby={undefined}
                            className="flex w-64 flex-col justify-between overflow-y-auto p-3"
                        >
                            <div>
                                <SheetTitle className="sr-only">Menu</SheetTitle>
                                <Brand onNavigate={closeDrawer} />
                                <NavLinks onNavigate={closeDrawer} />
                            </div>
                            <AccountLinks onNavigate={closeDrawer} />
                        </SheetContent>
                    </Sheet>
                    <Link to="/" className="flex min-w-0 items-center gap-2.5">
                        <BrandMark />
                        <span className="truncate text-sm font-semibold">mcp-manager</span>
                    </Link>
                </header>

                <GatewayPausedBanner />

                <main className="mx-auto flex w-full max-w-[1080px] flex-col gap-6 px-4 pt-6 pb-20 md:px-10 md:pt-8">{children}</main>
            </div>
        </div>
    );
}

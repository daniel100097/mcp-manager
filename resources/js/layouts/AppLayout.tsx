import { Link, router, usePage } from '@inertiajs/react';
import {
    Activity,
    Code2,
    FolderKanban,
    Home,
    KeyRound,
    Laptop,
    LogOut,
    PauseCircle,
    Play,
    Plug,
    Settings,
    Shield,
    X,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { SharedProps } from '../types';
import { Button } from '../components/ui';

interface NavItem {
    href: string;
    label: string;
    icon: ReactNode;
}

export function BrandMark() {
    return (
        <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-ink text-white shadow-xs">
            <svg viewBox="0 0 24 24" fill="none" className="size-4.5" aria-hidden="true">
                <path d="M5 7v5a7 7 0 0 0 14 0V7" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
                <circle cx="12" cy="12" r="2.75" fill="currentColor" />
            </svg>
        </span>
    );
}

function NavLink({ item, active }: { item: NavItem; active: boolean }) {
    return (
        <Link
            href={item.href}
            aria-current={active ? 'page' : undefined}
            className={`flex shrink-0 items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500/50 ${
                active
                    ? 'bg-white font-medium text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.05),0_1px_2px_rgb(0_0_0/0.04)]'
                    : 'text-zinc-600 hover:bg-black/[0.03] hover:text-zinc-950'
            }`}
        >
            <span className={active ? 'text-zinc-950' : 'text-zinc-400'}>{item.icon}</span>
            {item.label}
        </Link>
    );
}

function UserInitial({ name }: { name: string }) {
    const initial = name.trim().charAt(0).toUpperCase() || '?';
    return (
        <span
            aria-hidden="true"
            className="flex size-6 shrink-0 items-center justify-center rounded-full bg-zinc-200 text-[11px] font-semibold text-zinc-700"
        >
            {initial}
        </span>
    );
}

export default function AppLayout({ children }: { children: ReactNode; wide?: boolean }) {
    const page = usePage<SharedProps>();
    const { auth, counts, status } = page.props;
    const flash = page.flash as Record<string, unknown>;
    const flashToast = typeof flash?.toast === 'string' ? flash.toast : null;
    const incomingMessage = flashToast ?? status ?? null;
    const currentUrl = page.url.split('?')[0];

    const [visibleToast, setVisibleToast] = useState<string | null>(incomingMessage);
    const [resuming, setResuming] = useState(false);

    useEffect(() => {
        setVisibleToast(incomingMessage);
        if (!incomingMessage) return;
        const timer = window.setTimeout(() => setVisibleToast(null), 4500);
        return () => window.clearTimeout(timer);
    }, [incomingMessage, page.url]);

    const primaryNav: NavItem[] = [
        { href: '/', label: 'Home', icon: <Home className="size-4" /> },
        { href: '/machines', label: 'Machines', icon: <Laptop className="size-4" /> },
        { href: '/projects', label: 'Projects', icon: <FolderKanban className="size-4" /> },
        { href: '/tokens', label: 'Tokens', icon: <KeyRound className="size-4" /> },
        { href: '/activity', label: 'Activity', icon: <Activity className="size-4" /> },
    ];

    const toolsNav: NavItem[] = [
        { href: '/mcp-servers', label: 'MCP Servers', icon: <Plug className="size-4" /> },
        { href: '/custom-tools', label: 'Custom Tools', icon: <Code2 className="size-4" /> },
        { href: '/credentials', label: 'Credentials', icon: <Shield className="size-4" /> },
    ];

    const isActive = (href: string) =>
        href === '/' ? currentUrl === '/' : currentUrl === href || currentUrl.startsWith(`${href}/`);

    const subtitle = counts
        ? `${counts.machines} ${counts.machines === 1 ? 'machine' : 'machines'} · ${counts.mcp_servers} ${counts.mcp_servers === 1 ? 'MCP' : 'MCPs'}`
        : 'Control plane';

    const resumeGateway = () => {
        setResuming(true);
        router.delete('/gateway/pause', {
            preserveScroll: true,
            onFinish: () => setResuming(false),
        });
    };

    return (
        <div className="flex min-h-dvh flex-col bg-canvas text-sm text-zinc-600 md:flex-row">
            {/* Mobile top navigation */}
            <header className="sticky top-0 z-30 border-b border-black/[0.06] bg-canvas/95 backdrop-blur-sm md:hidden">
                <div className="flex items-center justify-between gap-3 px-4 py-3">
                    <Link href="/" className="flex min-w-0 items-center gap-2.5">
                        <BrandMark />
                        <div className="min-w-0">
                            <div className="truncate text-sm leading-4 font-semibold text-zinc-950">mcp-manager</div>
                            <div className="mt-0.5 truncate text-xs text-zinc-500">{subtitle}</div>
                        </div>
                    </Link>
                    {auth.user && (
                        <div className="flex shrink-0 items-center gap-1">
                            <Link
                                href="/settings/profile"
                                aria-label="Account settings"
                                className="flex size-8 items-center justify-center rounded-lg text-zinc-600 hover:bg-black/[0.04] hover:text-zinc-950"
                            >
                                <Settings className="size-4" />
                            </Link>
                            <button
                                type="button"
                                aria-label="Sign out"
                                onClick={() => router.post('/logout')}
                                className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-zinc-600 hover:bg-black/[0.04] hover:text-zinc-950"
                            >
                                <LogOut className="size-4" />
                            </button>
                        </div>
                    )}
                </div>
                <nav aria-label="Primary navigation" className="flex gap-1 overflow-x-auto px-3 pb-2.5">
                    {[...primaryNav, ...toolsNav].map((item) => (
                        <NavLink key={item.href} item={item} active={isActive(item.href)} />
                    ))}
                </nav>
            </header>

            {/* Desktop sticky sidebar */}
            <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col overflow-y-auto border-r border-black/[0.06] bg-canvas px-3 py-4 md:flex">
                <Link href="/" className="mb-5 flex items-center gap-2.5 px-2">
                    <BrandMark />
                    <div className="min-w-0">
                        <div className="truncate text-sm leading-4 font-semibold text-zinc-950">mcp-manager</div>
                        <div className="mt-0.5 truncate text-xs text-zinc-500">{subtitle}</div>
                    </div>
                </Link>

                <nav aria-label="Sidebar navigation" className="flex flex-1 flex-col gap-5">
                    <div className="flex flex-col gap-0.5">
                        {primaryNav.map((item) => (
                            <NavLink key={item.href} item={item} active={isActive(item.href)} />
                        ))}
                    </div>

                    <div className="flex flex-col gap-0.5">
                        <div className="mb-1 px-2.5 text-xs font-medium text-zinc-500">What agents use</div>
                        {toolsNav.map((item) => (
                            <NavLink key={item.href} item={item} active={isActive(item.href)} />
                        ))}
                    </div>
                </nav>

                {auth.user && (
                    <div className="mt-4 flex flex-col gap-0.5 border-t border-black/[0.06] pt-3">
                        <Link
                            href="/settings/profile"
                            aria-current={isActive('/settings') ? 'page' : undefined}
                            className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500/50 ${
                                isActive('/settings')
                                    ? 'bg-white font-medium text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.05)]'
                                    : 'text-zinc-700 hover:bg-black/[0.03] hover:text-zinc-950'
                            }`}
                        >
                            <UserInitial name={auth.user.name} />
                            <span className="truncate">{auth.user.name}</span>
                        </Link>
                        <button
                            type="button"
                            onClick={() => router.post('/logout')}
                            className="flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] text-zinc-500 transition-colors outline-none hover:bg-black/[0.03] hover:text-zinc-950 focus-visible:ring-2 focus-visible:ring-blue-500/50"
                        >
                            <LogOut className="size-4 text-zinc-400" />
                            Sign out
                        </button>
                    </div>
                )}
            </aside>

            <main className="flex min-w-0 flex-1 flex-col">
                {auth.user?.gateway_paused && (
                    <div
                        role="alert"
                        className="border-b border-amber-200/80 bg-amber-50 px-4 py-2.5 text-[13px] text-amber-950 sm:px-8"
                    >
                        <div className="mx-auto flex max-w-[1080px] flex-wrap items-center justify-between gap-3">
                            <div className="flex items-center gap-2">
                                <PauseCircle className="size-4 shrink-0 text-amber-700" />
                                <span>
                                    <strong className="font-semibold">Gateway paused:</strong> all agent tool calls and
                                    staged uploads are currently blocked.
                                </span>
                            </div>
                            <Button size="sm" variant="default" disabled={resuming} onClick={resumeGateway}>
                                <Play className="size-3.5" />
                                {resuming ? 'Resuming…' : 'Resume gateway'}
                            </Button>
                        </div>
                    </div>
                )}

                <div className="mx-auto flex w-full max-w-[1080px] flex-col gap-6 px-4 pt-6 pb-20 sm:px-8 md:px-10 md:pt-8">
                    {children}
                </div>
            </main>

            {visibleToast && (
                <div
                    role="status"
                    aria-live="polite"
                    className="fixed bottom-5 left-1/2 z-50 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-3 rounded-xl bg-ink px-4 py-2.5 text-[13px] font-medium text-white shadow-lg"
                >
                    <span>{visibleToast}</span>
                    <button
                        type="button"
                        onClick={() => setVisibleToast(null)}
                        aria-label="Dismiss notification"
                        className="cursor-pointer rounded-md p-0.5 text-zinc-400 transition-colors hover:text-white"
                    >
                        <X className="size-3.5" />
                    </button>
                </div>
            )}
        </div>
    );
}

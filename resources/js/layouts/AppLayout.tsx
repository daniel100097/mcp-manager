import { Link, router, usePage } from '@inertiajs/react';
import {
    Activity,
    Code2,
    FolderKanban,
    Home,
    KeyRound,
    Laptop,
    LogOut,
    Menu,
    PauseCircle,
    Play,
    Plug,
    Shield,
    X,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AuthUser, SharedProps } from '../types';
import { Button } from '../components/ui';

interface NavItem {
    href: string;
    label: string;
    icon: ReactNode;
}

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

const navRowClass =
    'flex items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500/50 md:py-2 md:text-[13px]';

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

function NavLink({ item, active, onNavigate }: { item: NavItem; active: boolean; onNavigate?: () => void }) {
    return (
        <Link
            href={item.href}
            onClick={onNavigate}
            aria-current={active ? 'page' : undefined}
            className={`${navRowClass} ${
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

function Sidebar({
    currentUrl,
    subtitle,
    user,
    headerAction,
    onNavigate,
}: {
    currentUrl: string;
    subtitle: string;
    user: AuthUser | null;
    headerAction?: ReactNode;
    onNavigate?: () => void;
}) {
    const isActive = (href: string) =>
        href === '/' ? currentUrl === '/' : currentUrl === href || currentUrl.startsWith(`${href}/`);

    return (
        <>
            <div className="mb-5 flex items-center justify-between gap-2">
                <Link href="/" onClick={onNavigate} className="flex min-w-0 items-center gap-2.5 px-2">
                    <BrandMark />
                    <div className="min-w-0">
                        <div className="truncate text-sm leading-4 font-semibold text-zinc-950">mcp-manager</div>
                        <div className="mt-0.5 truncate text-xs text-zinc-500">{subtitle}</div>
                    </div>
                </Link>
                {headerAction}
            </div>

            <nav aria-label="Main navigation" className="flex flex-1 flex-col gap-5">
                <div className="flex flex-col gap-0.5">
                    {primaryNav.map((item) => (
                        <NavLink key={item.href} item={item} active={isActive(item.href)} onNavigate={onNavigate} />
                    ))}
                </div>

                <div className="flex flex-col gap-0.5">
                    <div className="mb-1 px-2.5 text-xs font-medium text-zinc-500">What agents use</div>
                    {toolsNav.map((item) => (
                        <NavLink key={item.href} item={item} active={isActive(item.href)} onNavigate={onNavigate} />
                    ))}
                </div>
            </nav>

            {user && (
                <div className="mt-4 flex flex-col gap-0.5 border-t border-black/[0.06] pt-3">
                    <Link
                        href="/settings/profile"
                        onClick={onNavigate}
                        aria-current={isActive('/settings') ? 'page' : undefined}
                        className={`${navRowClass} ${
                            isActive('/settings')
                                ? 'bg-white font-medium text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.05)]'
                                : 'text-zinc-700 hover:bg-black/[0.03] hover:text-zinc-950'
                        }`}
                    >
                        <UserInitial name={user.name} />
                        <span className="truncate">{user.name}</span>
                    </Link>
                    <button
                        type="button"
                        onClick={() => router.post('/logout')}
                        className={`${navRowClass} cursor-pointer text-left text-zinc-500 hover:bg-black/[0.03] hover:text-zinc-950`}
                    >
                        <LogOut className="size-4 text-zinc-400" />
                        Sign out
                    </button>
                </div>
            )}
        </>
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
    const [menuOpen, setMenuOpen] = useState(false);
    const menuRef = useRef<HTMLDialogElement>(null);

    useEffect(() => {
        setVisibleToast(incomingMessage);
        if (!incomingMessage) return;
        const timer = window.setTimeout(() => setVisibleToast(null), 4500);
        return () => window.clearTimeout(timer);
    }, [incomingMessage, page.url]);

    useEffect(() => {
        const menu = menuRef.current;
        if (!menu) return;
        if (menuOpen && !menu.open) {
            menu.showModal();
        } else if (!menuOpen && menu.open) {
            menu.close();
        }
    }, [menuOpen]);

    // A modal left open past the mobile breakpoint would keep the desktop page inert...
    useEffect(() => {
        const desktop = window.matchMedia('(min-width: 768px)');
        const closeOnDesktop = () => {
            if (desktop.matches) setMenuOpen(false);
        };
        desktop.addEventListener('change', closeOnDesktop);
        return () => desktop.removeEventListener('change', closeOnDesktop);
    }, []);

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

    const closeMenu = () => setMenuOpen(false);

    return (
        <div className="flex min-h-dvh flex-col bg-canvas text-sm text-zinc-600 md:flex-row">
            <header className="sticky top-0 z-30 flex items-center gap-1.5 border-b border-black/[0.06] bg-canvas/95 px-2.5 py-2 backdrop-blur-sm md:hidden">
                <button
                    type="button"
                    aria-label="Open menu"
                    aria-haspopup="dialog"
                    aria-expanded={menuOpen}
                    onClick={() => setMenuOpen(true)}
                    className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-xl text-zinc-700 transition-colors outline-none hover:bg-black/[0.04] hover:text-zinc-950 focus-visible:ring-2 focus-visible:ring-blue-500/50"
                >
                    <Menu className="size-5" />
                </button>
                <Link href="/" className="flex min-w-0 items-center gap-2.5">
                    <BrandMark />
                    <span className="truncate text-sm font-semibold text-zinc-950">mcp-manager</span>
                </Link>
            </header>

            <dialog
                ref={menuRef}
                data-scroll-lock
                aria-label="Menu"
                onClose={closeMenu}
                onClick={(e) => {
                    if (e.target === menuRef.current) closeMenu();
                }}
                className="m-0 mr-auto h-dvh max-h-dvh w-72 max-w-[85vw] -translate-x-full bg-canvas p-0 text-left shadow-2xl transition-[translate,display,overlay] transition-discrete duration-200 ease-out open:translate-x-0 motion-reduce:transition-none starting:open:-translate-x-full"
            >
                <div className="flex h-full flex-col overflow-y-auto overscroll-contain px-3 py-4">
                    <Sidebar
                        currentUrl={currentUrl}
                        subtitle={subtitle}
                        user={auth.user}
                        onNavigate={closeMenu}
                        headerAction={
                            <button
                                type="button"
                                aria-label="Close menu"
                                onClick={closeMenu}
                                className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-xl text-zinc-500 transition-colors outline-none hover:bg-black/[0.04] hover:text-zinc-950 focus-visible:ring-2 focus-visible:ring-blue-500/50"
                            >
                                <X className="size-5" />
                            </button>
                        }
                    />
                </div>
            </dialog>

            <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col overflow-y-auto border-r border-black/[0.06] bg-canvas px-3 py-4 md:flex">
                <Sidebar currentUrl={currentUrl} subtitle={subtitle} user={auth.user} />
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

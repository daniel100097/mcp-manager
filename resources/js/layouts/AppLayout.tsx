import { Link, router, usePage } from '@inertiajs/react';
import {
    Activity,
    Code2,
    FolderKanban,
    Home,
    KeyRound,
    Laptop,
    LogOut,
    Plug,
    Settings,
    Shield,
} from 'lucide-react';
import type { ReactNode } from 'react';
import type { SharedProps } from '../types';

interface NavItem {
    href: string;
    label: string;
    icon: ReactNode;
    disabled?: boolean;
}

export function BrandMark() {
    return (
        <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-ink text-white shadow-xs">
            <svg viewBox="0 0 24 24" fill="none" className="size-4.5" aria-hidden="true">
                <path
                    d="M5 7v5a7 7 0 0 0 14 0V7"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                />
                <circle cx="12" cy="12" r="2.75" fill="currentColor" />
            </svg>
        </span>
    );
}

export default function AppLayout({
    children,
    wide = false,
}: {
    children: ReactNode;
    wide?: boolean;
}) {
    const page = usePage<SharedProps>();
    const { auth, counts, status } = page.props;
    const flash = page.flash as Record<string, unknown>;
    const toast = typeof flash?.toast === 'string' ? flash.toast : null;
    const currentUrl = page.url.split('?')[0];

    const primaryNav: NavItem[] = [
        { href: '/', label: 'Home', icon: <Home className="size-4" /> },
        { href: '/machines', label: 'Machines', icon: <Laptop className="size-4" /> },
        { href: '/projects', label: 'Projects', icon: <FolderKanban className="size-4" /> },
        { href: '/tokens', label: 'Tokens', icon: <KeyRound className="size-4" /> },
        {
            href: '/activity',
            label: 'Activity',
            icon: <Activity className="size-4" />,
            disabled: true,
        },
    ];

    const toolsNav: NavItem[] = [
        {
            href: '/mcp-servers',
            label: 'MCP Servers',
            icon: <Plug className="size-4" />,
            disabled: true,
        },
        {
            href: '/custom-tools',
            label: 'Custom Tools',
            icon: <Code2 className="size-4" />,
            disabled: true,
        },
        {
            href: '/credentials',
            label: 'Credentials',
            icon: <Shield className="size-4" />,
            disabled: true,
        },
    ];

    const isActive = (href: string) =>
        href === '/' ? currentUrl === '/' : currentUrl === href || currentUrl.startsWith(`${href}/`);

    const subtitle = counts
        ? `${counts.machines} ${counts.machines === 1 ? 'machine' : 'machines'} · ${counts.projects} ${counts.projects === 1 ? 'project' : 'projects'}`
        : 'Control plane';

    return (
        <div className="flex min-h-dvh bg-canvas text-sm text-zinc-600">
            <aside className="hidden w-60 shrink-0 flex-col border-r border-black/[0.06] bg-canvas px-3 py-4 md:flex">
                <Link href="/" className="mb-5 flex items-center gap-2.5 px-2">
                    <BrandMark />
                    <div className="min-w-0">
                        <div className="truncate text-[14px] leading-4 font-semibold text-zinc-950">
                            mcp-manager
                        </div>
                        <div className="mt-0.5 truncate text-[12px] text-zinc-400">{subtitle}</div>
                    </div>
                </Link>

                <nav className="flex flex-1 flex-col gap-5">
                    <div className="flex flex-col gap-0.5">
                        {primaryNav.map((item) =>
                            item.disabled ? (
                                <span
                                    key={item.href}
                                    className="flex items-center justify-between rounded-xl px-2.5 py-2 text-[13.5px] text-zinc-400"
                                >
                                    <span className="flex items-center gap-2.5">
                                        {item.icon}
                                        {item.label}
                                    </span>
                                    <span className="text-[10px] font-medium uppercase">Soon</span>
                                </span>
                            ) : (
                                <Link
                                    key={item.href}
                                    href={item.href}
                                    className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13.5px] transition-colors ${
                                        isActive(item.href)
                                            ? 'bg-white font-medium text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.05),0_1px_2px_rgb(0_0_0/0.04)]'
                                            : 'text-zinc-600 hover:bg-black/[0.03] hover:text-zinc-950'
                                    }`}
                                >
                                    <span
                                        className={
                                            isActive(item.href) ? 'text-zinc-950' : 'text-zinc-400'
                                        }
                                    >
                                        {item.icon}
                                    </span>
                                    {item.label}
                                </Link>
                            ),
                        )}
                    </div>

                    <div className="flex flex-col gap-0.5">
                        <div className="mb-1 px-2.5 text-[11.5px] font-medium text-zinc-400">
                            What agents use
                        </div>
                        {toolsNav.map((item) =>
                            item.disabled ? (
                                <span
                                    key={item.href}
                                    className="flex items-center justify-between rounded-xl px-2.5 py-2 text-[13.5px] text-zinc-400"
                                >
                                    <span className="flex items-center gap-2.5">
                                        {item.icon}
                                        {item.label}
                                    </span>
                                    <span className="text-[10px] font-medium uppercase">Soon</span>
                                </span>
                            ) : (
                                <Link
                                    key={item.href}
                                    href={item.href}
                                    className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13.5px] transition-colors ${
                                        isActive(item.href)
                                            ? 'bg-white font-medium text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.05),0_1px_2px_rgb(0_0_0/0.04)]'
                                            : 'text-zinc-600 hover:bg-black/[0.03] hover:text-zinc-950'
                                    }`}
                                >
                                    <span
                                        className={
                                            isActive(item.href) ? 'text-zinc-950' : 'text-zinc-400'
                                        }
                                    >
                                        {item.icon}
                                    </span>
                                    {item.label}
                                </Link>
                            ),
                        )}
                    </div>
                </nav>

                {auth.user && (
                    <div className="mt-4 flex flex-col gap-0.5 border-t border-black/[0.06] pt-3">
                        <Link
                            href="/settings/profile"
                            className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] transition-colors ${
                                isActive('/settings')
                                    ? 'bg-white font-medium text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.05)]'
                                    : 'text-zinc-600 hover:bg-black/[0.03] hover:text-zinc-950'
                            }`}
                        >
                            <Settings className="size-4 text-zinc-400" />
                            <span className="truncate">{auth.user.name}</span>
                        </Link>
                        <button
                            type="button"
                            onClick={() => router.post('/logout')}
                            className="flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] text-zinc-500 transition-colors hover:bg-black/[0.03] hover:text-zinc-950"
                        >
                            <LogOut className="size-4 text-zinc-400" />
                            Sign out
                        </button>
                    </div>
                )}
            </aside>

            <main className="flex min-w-0 flex-1 flex-col">
                <div
                    className={`mx-auto flex w-full flex-col gap-6 px-4 pt-6 pb-16 sm:px-8 md:px-10 md:pt-8 ${
                        wide ? 'max-w-[1120px]' : 'max-w-[980px]'
                    }`}
                >
                    {(toast || status) && (
                        <div
                            role="status"
                            className="rounded-xl bg-white px-4 py-2.5 text-[13px] font-medium text-zinc-900 shadow-[0_0_0_1px_rgb(0_0_0/0.08),0_2px_8px_rgb(0_0_0/0.04)]"
                        >
                            {toast ?? status}
                        </div>
                    )}
                    {children}
                </div>
            </main>
        </div>
    );
}

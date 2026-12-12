import { Link } from '@inertiajs/react';
import { ChevronDown } from 'lucide-react';
import {
    useEffect,
    useRef,
    type ButtonHTMLAttributes,
    type InputHTMLAttributes,
    type ReactNode,
    type SelectHTMLAttributes,
    type TextareaHTMLAttributes,
} from 'react';

export const cardClass =
    'rounded-xl bg-white shadow-[0_0_0_1px_rgb(0_0_0/0.06),0_1px_2px_rgb(0_0_0/0.04),0_4px_12px_rgb(0_0_0/0.04)]';

export function Card({
    title,
    description,
    action,
    className = '',
    children,
}: {
    title?: string;
    description?: string;
    action?: ReactNode;
    className?: string;
    children: ReactNode;
}) {
    return (
        <section className={`${cardClass} overflow-hidden ${className}`}>
            {(title || action) && (
                <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3">
                    <div className="min-w-0">
                        {title && <h2 className="text-sm leading-5 font-semibold text-zinc-950">{title}</h2>}
                        {description && <p className="mt-0.5 text-[13px] text-zinc-500">{description}</p>}
                    </div>
                    {action && <div className="shrink-0">{action}</div>}
                </div>
            )}
            {children}
        </section>
    );
}

export function PageHeader({
    backHref,
    backLabel,
    title,
    subtitle,
    badges,
    actions,
}: {
    backHref?: string;
    backLabel?: string;
    title: string;
    subtitle?: string;
    badges?: ReactNode;
    actions?: ReactNode;
}) {
    return (
        <header className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
                {backHref && backLabel && (
                    <p className="text-[13px] text-zinc-500">
                        <Link href={backHref} className="transition-colors hover:text-zinc-950">
                            {backLabel}
                        </Link>{' '}
                        <span aria-hidden="true">/</span> <span className="text-zinc-700">{title}</span>
                    </p>
                )}
                <div className={`${backHref ? 'mt-1' : ''} flex flex-wrap items-center gap-2.5`}>
                    <h1 className="text-[22px] leading-7 font-semibold tracking-[-0.02em] text-zinc-950">{title}</h1>
                    {badges}
                </div>
                {subtitle && <p className="mt-1 text-[13px] text-zinc-500">{subtitle}</p>}
            </div>
            {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
        </header>
    );
}

const buttonVariants = {
    primary: 'bg-ink text-white hover:bg-ink-2 disabled:bg-zinc-300',
    default:
        'bg-white text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.08),0_1px_2px_rgb(0_0_0/0.04)] hover:bg-zinc-50 disabled:text-zinc-400',
    soft: 'bg-zinc-100 text-zinc-900 hover:bg-zinc-200/70 disabled:text-zinc-400',
    danger: 'bg-white text-danger shadow-[0_0_0_1px_rgb(0_0_0/0.08),0_1px_2px_rgb(0_0_0/0.04)] hover:bg-[#fef3f2] disabled:text-red-300',
    'danger-solid': 'bg-danger text-white hover:bg-[#912018] disabled:bg-red-300',
    ghost: 'text-zinc-600 hover:bg-zinc-100 hover:text-zinc-950 disabled:text-zinc-300',
    'ghost-danger': 'text-zinc-500 hover:bg-[#fef3f2] hover:text-danger disabled:text-zinc-300',
};

const buttonSizes = {
    sm: 'h-8 gap-1.5 rounded-lg px-3 text-[13px]',
    md: 'h-9 gap-1.5 rounded-[10px] px-3.5 text-sm',
    lg: 'h-10 gap-2 rounded-xl px-4 text-sm',
};

export function Button({
    variant = 'default',
    size = 'md',
    className = '',
    type = 'button',
    ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: keyof typeof buttonVariants;
    size?: keyof typeof buttonSizes;
}) {
    return (
        <button
            type={type}
            className={`inline-flex shrink-0 cursor-pointer items-center justify-center font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500/50 disabled:cursor-not-allowed ${buttonVariants[variant]} ${buttonSizes[size]} ${className}`}
            {...props}
        />
    );
}

export function ToggleSwitch({
    checked,
    disabled,
    onChange,
    label,
}: {
    checked: boolean;
    disabled?: boolean;
    onChange: (next: boolean) => void;
    label: string;
}) {
    return (
        <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={label}
            disabled={disabled}
            onClick={() => onChange(!checked)}
            className={`relative inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500/50 disabled:cursor-not-allowed disabled:opacity-50 ${
                checked ? 'bg-blue-600' : 'bg-zinc-300'
            }`}
        >
            <span
                className={`inline-block size-4.5 rounded-full bg-white shadow-xs transition-transform ${
                    checked ? 'translate-x-[18px]' : 'translate-x-[3px]'
                }`}
            />
        </button>
    );
}

const fieldControlBase =
    'rounded-[10px] bg-white text-sm text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.1)] transition-shadow outline-none placeholder:text-zinc-400 focus:ring-2 focus:ring-blue-500/50 disabled:cursor-not-allowed disabled:bg-zinc-50 disabled:text-zinc-500';

export function Input({ className = '', ...props }: InputHTMLAttributes<HTMLInputElement>) {
    return <input className={`h-9 w-full px-3 ${fieldControlBase} ${className}`} {...props} />;
}

export function Select({ className = '', children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
    return (
        <div className={`relative ${className}`}>
            <select className={`h-9 w-full appearance-none pr-9 pl-3 ${fieldControlBase}`} {...props}>
                {children}
            </select>
            <ChevronDown
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-zinc-400"
            />
        </div>
    );
}

export function Textarea({ className = '', ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
    return <textarea className={`w-full px-3 py-2 ${fieldControlBase} ${className}`} {...props} />;
}

export function Field({
    label,
    hint,
    error,
    required,
    className = '',
    children,
}: {
    label: string;
    hint?: string;
    error?: string;
    required?: boolean;
    className?: string;
    children: ReactNode;
}) {
    return (
        <label className={`block ${className}`}>
            <span className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                {label}
                {required && <span className="ml-0.5 text-danger">*</span>}
            </span>
            {children}
            {hint && <span className="mt-1 block text-xs text-zinc-500">{hint}</span>}
            <FieldError message={error} />
        </label>
    );
}

export function SegmentedControl<T extends string>({
    options,
    value,
    onChange,
    ariaLabel,
}: {
    options: ReadonlyArray<{ value: T; label: string; disabled?: boolean; title?: string }>;
    value: T;
    onChange: (next: T) => void;
    ariaLabel: string;
}) {
    return (
        <div
            role="group"
            aria-label={ariaLabel}
            className="inline-flex shrink-0 items-center rounded-lg bg-canvas p-0.5 text-xs whitespace-nowrap shadow-[inset_0_0_0_1px_rgb(0_0_0/0.06)]"
        >
            {options.map((opt) => {
                const active = opt.value === value;
                return (
                    <button
                        key={opt.value}
                        type="button"
                        aria-pressed={active}
                        disabled={opt.disabled}
                        title={opt.title}
                        onClick={() => onChange(opt.value)}
                        className={`rounded-md px-2.5 py-1 font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500/50 ${
                            active
                                ? 'bg-white text-zinc-950 shadow-xs'
                                : opt.disabled
                                  ? 'cursor-not-allowed text-zinc-300'
                                  : 'cursor-pointer text-zinc-500 hover:text-zinc-900'
                        }`}
                    >
                        {opt.label}
                    </button>
                );
            })}
        </div>
    );
}

export function Badge({
    tone = 'neutral',
    children,
}: {
    tone?: 'neutral' | 'blue' | 'green' | 'amber' | 'red';
    children: ReactNode;
}) {
    const tones = {
        neutral: 'bg-zinc-100 text-zinc-700',
        blue: 'bg-blue-50 text-blue-700',
        green: 'bg-emerald-50 text-emerald-700',
        amber: 'bg-amber-50 text-amber-800',
        red: 'bg-red-50 text-danger',
    };
    return (
        <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${tones[tone]}`}>
            {children}
        </span>
    );
}

export function FieldError({ message }: { message?: string }) {
    if (!message) return null;
    return (
        <p role="alert" className="mt-1 text-xs text-danger">
            {message}
        </p>
    );
}

export function ConfirmDialog({
    open,
    title,
    description,
    confirmLabel = 'Delete',
    cancelLabel = 'Cancel',
    pending = false,
    onConfirm,
    onCancel,
}: {
    open: boolean;
    title: string;
    description: string;
    confirmLabel?: string;
    cancelLabel?: string;
    pending?: boolean;
    onConfirm: () => void;
    onCancel: () => void;
}) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const cancelBtnRef = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        const el = dialogRef.current;
        if (!el) return;
        if (open && !el.open) {
            el.showModal();
            cancelBtnRef.current?.focus();
        } else if (!open && el.open) {
            el.close();
        }
    }, [open]);

    return (
        <dialog
            ref={dialogRef}
            onCancel={(e) => {
                e.preventDefault();
                if (!pending) onCancel();
            }}
            onClick={(e) => {
                if (e.target === dialogRef.current && !pending) {
                    onCancel();
                }
            }}
            className="m-auto w-[min(440px,calc(100vw-2rem))] rounded-xl bg-white p-0 text-left shadow-2xl"
        >
            <div className="p-6">
                <h2 className="text-[15px] font-semibold text-zinc-950">{title}</h2>
                <p className="mt-2 text-[13px] leading-relaxed text-zinc-600">{description}</p>
                <div className="mt-6 flex items-center justify-end gap-2">
                    <button
                        ref={cancelBtnRef}
                        type="button"
                        disabled={pending}
                        onClick={onCancel}
                        className="inline-flex h-9 cursor-pointer items-center justify-center rounded-[10px] bg-white px-3.5 text-sm font-medium text-zinc-900 shadow-[0_0_0_1px_rgb(0_0_0/0.08)] hover:bg-zinc-50 focus-visible:ring-2 focus-visible:ring-blue-500/50 focus-visible:outline-none disabled:opacity-50"
                    >
                        {cancelLabel}
                    </button>
                    <Button variant="danger-solid" disabled={pending} onClick={onConfirm}>
                        {pending ? 'Working…' : confirmLabel}
                    </Button>
                </div>
            </div>
        </dialog>
    );
}

export function DangerZone({
    title = 'Danger zone',
    description,
    buttonLabel,
    onAction,
}: {
    title?: string;
    description: string;
    buttonLabel: string;
    onAction: () => void;
}) {
    return (
        <section className="rounded-xl border border-red-200/80 bg-white px-5 py-4 shadow-[0_1px_2px_rgb(0_0_0/0.03)]">
            <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0">
                    <h2 className="text-sm font-semibold text-danger">{title}</h2>
                    <p className="mt-0.5 text-[13px] text-zinc-600">{description}</p>
                </div>
                <Button variant="danger" onClick={onAction}>
                    {buttonLabel}
                </Button>
            </div>
        </section>
    );
}

export function formatRelativeTime(iso: string | null): string {
    if (!iso) return 'Never';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
    if (diffSec < 60) return 'Just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function formatAbsoluteTime(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

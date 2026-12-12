import type {
    ButtonHTMLAttributes,
    InputHTMLAttributes,
    ReactNode,
    SelectHTMLAttributes,
    TextareaHTMLAttributes,
} from 'react';

export const cardClass =
    'rounded-2xl bg-white shadow-[0_0_0_1px_rgb(0_0_0/0.06),0_1px_2px_rgb(0_0_0/0.04),0_4px_12px_rgb(0_0_0/0.04)]';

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
                        {title && (
                            <h2 className="text-[15px] leading-5 font-semibold text-zinc-950">
                                {title}
                            </h2>
                        )}
                        {description && (
                            <p className="mt-0.5 text-[13px] text-zinc-500">{description}</p>
                        )}
                    </div>
                    {action}
                </div>
            )}
            {children}
        </section>
    );
}

const buttonVariants = {
    primary: 'bg-ink text-white hover:bg-ink-2 disabled:bg-zinc-300',
    default:
        'bg-white text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.08),0_1px_2px_rgb(0_0_0/0.04)] hover:bg-zinc-50 disabled:text-zinc-400',
    soft: 'bg-zinc-100 text-zinc-900 hover:bg-zinc-200/70 disabled:text-zinc-400',
    danger: 'bg-white text-[#b42318] shadow-[0_0_0_1px_rgb(0_0_0/0.08),0_1px_2px_rgb(0_0_0/0.04)] hover:bg-[#fef3f2] disabled:text-red-300',
    ghost: 'text-zinc-600 hover:bg-zinc-100 hover:text-zinc-950 disabled:text-zinc-300',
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
            className={`inline-flex shrink-0 cursor-pointer items-center justify-center font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-300 disabled:cursor-not-allowed ${buttonVariants[variant]} ${buttonSizes[size]} ${className}`}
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
            className={`relative inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 disabled:cursor-not-allowed disabled:opacity-50 ${
                checked ? 'bg-blue-600' : 'bg-zinc-200'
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

export function Input({
    className = '',
    ...props
}: InputHTMLAttributes<HTMLInputElement>) {
    return (
        <input
            className={`h-9 w-full rounded-[10px] bg-white px-3 text-sm text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.1)] transition-shadow outline-none placeholder:text-zinc-400 focus:shadow-[0_0_0_2px_rgb(21_23_26/0.25)] ${className}`}
            {...props}
        />
    );
}

export function Select({
    className = '',
    ...props
}: SelectHTMLAttributes<HTMLSelectElement>) {
    return (
        <select
            className={`h-9 w-full rounded-[10px] bg-white px-3 text-sm text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.1)] transition-shadow outline-none focus:shadow-[0_0_0_2px_rgb(21_23_26/0.25)] ${className}`}
            {...props}
        />
    );
}

export function Textarea({
    className = '',
    ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement>) {
    return (
        <textarea
            className={`w-full rounded-[10px] bg-white px-3 py-2 text-sm text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.1)] transition-shadow outline-none placeholder:text-zinc-400 focus:shadow-[0_0_0_2px_rgb(21_23_26/0.25)] ${className}`}
            {...props}
        />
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
        neutral: 'bg-zinc-100 text-zinc-600',
        blue: 'bg-blue-50 text-blue-700',
        green: 'bg-emerald-50 text-emerald-700',
        amber: 'bg-amber-50 text-amber-700',
        red: 'bg-red-50 text-[#b42318]',
    };
    return (
        <span
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${tones[tone]}`}
        >
            {children}
        </span>
    );
}

export function FieldError({ message }: { message?: string }) {
    if (!message) return null;
    return <p className="mt-1 text-xs text-[#b42318]">{message}</p>;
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

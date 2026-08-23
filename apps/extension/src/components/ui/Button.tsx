import type { ButtonHTMLAttributes, PropsWithChildren } from 'react';

type ButtonProps = PropsWithChildren<
  ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  }
>;

const variants = {
  primary: 'bg-cyan-300 text-slate-950 hover:bg-cyan-200 disabled:bg-slate-700',
  secondary:
    'border border-white/12 bg-white/6 text-slate-100 hover:bg-white/10 disabled:text-slate-500',
  ghost: 'bg-transparent text-slate-300 hover:bg-white/6 disabled:text-slate-600',
  danger: 'bg-red-400/15 text-red-200 hover:bg-red-400/25 disabled:text-slate-600',
} as const;

export function Button({
  children,
  className = '',
  type = 'button',
  variant = 'primary',
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`inline-flex min-h-10 items-center justify-center rounded-xl px-4 text-sm font-semibold transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-300 disabled:cursor-not-allowed disabled:opacity-65 ${variants[variant]} ${className}`}
      {...props}
    >
      {children}
    </button>
  );
}

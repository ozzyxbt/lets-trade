import type { PropsWithChildren } from 'react';

export function Badge({
  children,
  tone = 'neutral',
}: PropsWithChildren<{ tone?: 'neutral' | 'good' | 'warn' }>) {
  const toneClass = {
    neutral: 'border-white/10 bg-white/6 text-slate-300',
    good: 'border-emerald-300/20 bg-emerald-300/10 text-emerald-200',
    warn: 'border-amber-300/20 bg-amber-300/10 text-amber-100',
  }[tone];
  return (
    <span className={`rounded-full border px-2.5 py-1 text-[11px] font-semibold ${toneClass}`}>
      {children}
    </span>
  );
}

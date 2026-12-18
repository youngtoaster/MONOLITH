import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { X } from 'lucide-react';

export interface StudioModalShellProps {
  open: boolean;
  onClose?: () => void;
  closeDisabled?: boolean;
  focusOnOpen?: boolean;
  maxWidthClass?: string;
  heightClass?: string;
  zIndexClass?: string;
  ariaLabel?: string;
  accent?: 'amber' | 'cyan' | 'emerald';
  icon?: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  headerRight?: React.ReactNode;
  footer?: React.ReactNode;
  bodyClassName?: string;
  children: React.ReactNode;
}

const ACCENT_LINE: Record<NonNullable<StudioModalShellProps['accent']>, string> = {
  amber: 'from-[#E59A3C] via-[#F2B15B]/75 to-transparent',
  cyan: 'from-[#38B2C4] via-[#69CDDC]/75 to-transparent',
  emerald: 'from-[#45C486] via-[#6EE7B7]/70 to-transparent',
};

/**
 * Shared machined-hardware chassis shell used across all MONOLITH studio dialogs
 * and menus so typography, top bevel contrast, keyboard dismissal, and spacing
 * follow one consistent architectural system.
 */
export const StudioModalShell: React.FC<StudioModalShellProps> = ({
  open,
  onClose,
  closeDisabled = false,
  focusOnOpen = false,
  maxWidthClass = 'max-w-[600px]',
  heightClass = 'max-h-[90vh]',
  zIndexClass = 'z-50',
  ariaLabel,
  accent = 'amber',
  icon,
  title,
  subtitle,
  headerRight,
  footer,
  bodyClassName = 'p-6 overflow-y-auto space-y-5 text-[12px]',
  children,
}) => {
  useEffect(() => {
    if (!open || !onClose || closeDisabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog[open]')) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, closeDisabled]);

  const dialogRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (open && focusOnOpen) dialogRef.current?.focus({ preventScroll: true });
  }, [open, focusOnOpen]);

  if (!open) return null;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      tabIndex={focusOnOpen ? -1 : undefined}
      aria-modal="true"
      aria-label={ariaLabel}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && onClose && !closeDisabled) {
          onClose();
        }
      }}
      className={`studio-modal-overlay fixed inset-0 ${zIndexClass} bg-[#050608]/82 backdrop-blur-md flex items-center justify-center p-4 sm:p-6`}
    >
      <div
        className={`relative w-full ${maxWidthClass} ${heightClass} studio-dialog rounded-[12px] border border-white/[0.11] shadow-[0_32px_90px_rgba(0,0,0,0.88),inset_0_1px_0_rgba(255,255,255,0.08)] overflow-hidden flex flex-col`}
      >
        {/* Top precision anodized accent hairline */}
        <div
          aria-hidden="true"
          className={`h-[2px] w-full bg-gradient-to-r ${ACCENT_LINE[accent]} theme-accent-bar opacity-90 shrink-0`}
        />

        {/* Header Strip */}
        <header className="studio-panel-bar px-3 sm:px-6 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            {icon && (
              <div className="w-8 h-8 rounded-[7px] hw-well border border-white/[0.08] flex items-center justify-center shrink-0">
                {icon}
              </div>
            )}
            <div className="min-w-0">
              <div className="dialog-heading text-[17px] font-semibold tracking-tight text-studio-ink truncate flex items-center gap-2">
                {title}
              </div>
              {subtitle && (
                <div className="text-[12px] text-[#8E96A8] leading-snug mt-0.5">
                  {subtitle}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {headerRight}
            {onClose && (
              <button
                type="button"
                disabled={closeDisabled}
                onClick={onClose}
                aria-label="Close modal"
                className="w-8 h-8 rounded-[7px] hw-well border border-white/[0.07] flex items-center justify-center text-[#949CAE] hover:text-white hover:border-white/[0.16] transition-colors disabled:opacity-40"
              >
                <X size={15} />
              </button>
            )}
          </div>
        </header>

        {/* Body */}
        <div className={`flex-1 min-h-0 min-w-0 ${bodyClassName}`}>{children}</div>

        {/* Footer */}
        {footer && (
          <footer className="px-3 sm:px-6 py-3.5 bg-[#0D0F13]/95 border-t border-white/[0.08] flex flex-wrap items-center justify-between gap-3 shrink-0">
            {footer}
          </footer>
        )}
      </div>
    </div>
  );
};

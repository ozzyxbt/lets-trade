export const DESK_WIDGET_STYLE_ID = 'desk-swap-widget-styles';

export const DESK_WIDGET_CSS = `
.desk-widget {
  --desk-bg: #ffffff;
  --desk-surface: #f8fafc;
  --desk-surface-hover: #f1f5f9;
  --desk-border: #e2e8f0;
  --desk-text: #0f172a;
  --desk-muted: #64748b;
  --desk-accent: #2563eb;
  --desk-accent-hover: #1d4ed8;
  --desk-accent-text: #ffffff;
  --desk-success: #059669;
  --desk-success-bg: #ecfdf5;
  --desk-danger: #dc2626;
  --desk-danger-bg: #fef2f2;
  --desk-warning: #d97706;
  --desk-warning-bg: #fffbeb;
  --desk-radius: 12px;
  --desk-radius-sm: 8px;
  --desk-font: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --desk-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;

  font-family: var(--desk-font);
  color: var(--desk-text);
  background: var(--desk-bg);
  border: 1px solid var(--desk-border);
  border-radius: var(--desk-radius);
  overflow: hidden;
  box-sizing: border-box;
  line-height: 1.45;
  font-size: 14px;
}

.desk-widget[data-theme="dark"] {
  --desk-bg: #0b1120;
  --desk-surface: #111827;
  --desk-surface-hover: #1e293b;
  --desk-border: #1e293b;
  --desk-text: #f8fafc;
  --desk-muted: #94a3b8;
  --desk-accent: #3b82f6;
  --desk-accent-hover: #2563eb;
  --desk-accent-text: #ffffff;
  --desk-success: #34d399;
  --desk-success-bg: rgba(16, 185, 129, 0.14);
  --desk-danger: #f87171;
  --desk-danger-bg: rgba(239, 68, 68, 0.14);
  --desk-warning: #fbbf24;
  --desk-warning-bg: rgba(245, 158, 11, 0.14);
}

.desk-widget *,
.desk-widget *::before,
.desk-widget *::after {
  box-sizing: border-box;
}

.desk-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--desk-border);
  background: var(--desk-surface);
}

.desk-brand {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.desk-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  letter-spacing: -0.01em;
}

.desk-subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--desk-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.desk-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: var(--desk-success-bg);
  color: var(--desk-success);
  white-space: nowrap;
}

.desk-pill--muted {
  background: var(--desk-surface-hover);
  color: var(--desk-muted);
}

.desk-tabs {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  border-bottom: 1px solid var(--desk-border);
  background: var(--desk-bg);
}

.desk-tab {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--desk-muted);
  font-family: inherit;
  font-size: 13px;
  font-weight: 600;
  padding: 10px 8px;
  cursor: pointer;
  border-bottom: 2px solid transparent;
  transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
}

.desk-tab:hover {
  color: var(--desk-text);
  background: var(--desk-surface);
}

.desk-tab[aria-selected="true"] {
  color: var(--desk-accent);
  border-bottom-color: var(--desk-accent);
}

.desk-body {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.desk-card {
  border: 1px solid var(--desk-border);
  border-radius: var(--desk-radius-sm);
  background: var(--desk-surface);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.desk-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.desk-mono {
  font-family: var(--desk-mono);
  font-size: 12px;
}

.desk-card-link {
  color: var(--desk-accent);
  text-decoration: none;
  font-weight: 600;
}

.desk-card-link:hover {
  text-decoration: underline;
}

.desk-muted {
  color: var(--desk-muted);
  font-size: 12px;
}

.desk-label {
  display: block;
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 4px;
  color: var(--desk-text);
}

.desk-input,
.desk-select {
  width: 100%;
  padding: 8px 10px;
  border-radius: var(--desk-radius-sm);
  border: 1px solid var(--desk-border);
  background: var(--desk-bg);
  color: var(--desk-text);
  font-family: inherit;
  font-size: 13px;
}

.desk-input:focus,
.desk-select:focus {
  outline: 2px solid var(--desk-accent);
  outline-offset: -1px;
}

.desk-btn {
  appearance: none;
  border: 1px solid transparent;
  border-radius: var(--desk-radius-sm);
  padding: 8px 14px;
  font-family: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  transition: background 0.15s ease, opacity 0.15s ease;
}

.desk-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.desk-btn--primary {
  background: var(--desk-accent);
  color: var(--desk-accent-text);
}

.desk-btn--primary:hover:not(:disabled) {
  background: var(--desk-accent-hover);
}

.desk-btn--secondary {
  background: var(--desk-bg);
  color: var(--desk-text);
  border-color: var(--desk-border);
}

.desk-btn--secondary:hover:not(:disabled) {
  background: var(--desk-surface-hover);
}

.desk-btn--danger {
  background: var(--desk-danger-bg);
  color: var(--desk-danger);
  border-color: transparent;
}

.desk-alert {
  border-radius: var(--desk-radius-sm);
  padding: 10px 12px;
  font-size: 12px;
}

.desk-alert--error {
  background: var(--desk-danger-bg);
  color: var(--desk-danger);
}

.desk-alert--success {
  background: var(--desk-success-bg);
  color: var(--desk-success);
}

.desk-alert--info {
  background: var(--desk-warning-bg);
  color: var(--desk-warning);
}

.desk-asset-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 8px;
}

.desk-asset-option {
  text-align: left;
  border: 1px solid var(--desk-border);
  border-radius: var(--desk-radius-sm);
  padding: 8px 10px;
  background: var(--desk-bg);
  color: var(--desk-text);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.desk-asset-option[data-selected="true"] {
  border-color: var(--desk-accent);
  box-shadow: 0 0 0 1px var(--desk-accent);
}

.desk-diff {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  padding: 10px;
  border-radius: var(--desk-radius-sm);
  background: var(--desk-bg);
  border: 1px dashed var(--desk-border);
}

.desk-footer {
  padding: 10px 16px;
  border-top: 1px solid var(--desk-border);
  background: var(--desk-surface);
  font-size: 11px;
  color: var(--desk-muted);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
`;

export function ensureDeskWidgetStyles(root: Document | ShadowRoot = document): void {
  if (root instanceof Document) {
    if (root.getElementById(DESK_WIDGET_STYLE_ID) !== null) return;
    const style = root.createElement('style');
    style.id = DESK_WIDGET_STYLE_ID;
    style.textContent = DESK_WIDGET_CSS;
    root.head.appendChild(style);
    return;
  }
  if (root.querySelector(`style[data-desk-widget="${DESK_WIDGET_STYLE_ID}"]`) !== null) return;
  const style = root.ownerDocument.createElement('style');
  style.setAttribute('data-desk-widget', DESK_WIDGET_STYLE_ID);
  style.textContent = DESK_WIDGET_CSS;
  root.appendChild(style);
}

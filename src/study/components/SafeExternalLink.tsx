import { sanitizeHttpUrl } from '../../shared/validation/url-security';

export interface SafeExternalLinkProps {
  url: string | undefined | null;
  label: string;
}

export function SafeExternalLink({ url, label }: SafeExternalLinkProps) {
  const safeHref = sanitizeHttpUrl(url);
  if (!safeHref) {
    return (
      <span className="study-muted" style={{ fontSize: 12.5 }}>
        {label}
      </span>
    );
  }
  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      style={{ color: 'var(--accent-ink)', fontSize: 12.5 }}
    >
      {label}
    </a>
  );
}

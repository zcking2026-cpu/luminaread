import type { ParsedSentencePayload } from '../../shared/types/messages';

export interface SentenceCardProps {
  structured: ParsedSentencePayload;
}

export function SentenceCard({ structured }: SentenceCardProps) {
  const { translation, dissection, extensions } = structured;

  return (
    <>
      {translation && (
        <div className="lr-card-section">
          <div className="lr-section-title">参考译文</div>
          <div className="lr-prose">{translation}</div>
        </div>
      )}

      {(dissection.coreTrunk ||
        dissection.clauses.length > 0 ||
        dissection.grammarPoints.length > 0) && (
        <div className="lr-card-section">
          <div className="lr-section-title">长难句结构拆解</div>
          {dissection.coreTrunk && (
            <div>
              <span className="lr-clause-role">核心主干：</span>
              <span className="lr-clause-text">{dissection.coreTrunk}</span>
            </div>
          )}
          {dissection.clauses.map((c, idx) => (
            <div key={idx} className="lr-clause-item">
              <span className="lr-clause-role">{c.role}</span>
              {c.text && <span className="lr-clause-text">{c.text}</span>}
              {c.explanation && <span className="lr-muted">{c.explanation}</span>}
            </div>
          ))}
          {dissection.grammarPoints.length > 0 && (
            <div className="lr-tag-row">
              {dissection.grammarPoints.map((g, idx) => (
                <span key={idx} className="lr-tag">
                  {g}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {(extensions.patterns.length > 0 ||
        extensions.examples.length > 0 ||
        extensions.nuanceNote) && (
        <div className="lr-card-section">
          <div className="lr-section-title">进一步拓展</div>
          {extensions.patterns.map((p, idx) => (
            <div key={idx} className="lr-clause-item">
              <span className="lr-clause-text">{p.template}</span>
              {p.explanation && <span className="lr-muted">{p.explanation}</span>}
            </div>
          ))}
          {extensions.examples.map((ex, idx) => (
            <div key={idx} className="lr-prose">
              <div>{ex.en}</div>
              <div className="lr-muted">{ex.zh}</div>
            </div>
          ))}
          {extensions.nuanceNote && <div className="lr-muted">{extensions.nuanceNote}</div>}
        </div>
      )}
    </>
  );
}

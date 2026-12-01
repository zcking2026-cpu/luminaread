import type { ParsedWordPayload } from '../../shared/types/messages';

export interface WordCardProps {
  structured: ParsedWordPayload;
}

export function WordCard({ structured }: WordCardProps) {
  return (
    <div className="lr-card-section">
      <div className="lr-word-head">
        <span className="lr-word-title">{structured.displayWord}</span>
        {structured.partOfSpeech && <span className="lr-word-meta">{structured.partOfSpeech}</span>}
        {structured.phonetic && <span className="lr-word-meta">{structured.phonetic}</span>}
      </div>

      <div className="lr-meaning-highlight">{structured.contextMeaning}</div>

      {structured.nuanceNote && <div className="lr-prose">{structured.nuanceNote}</div>}

      {structured.otherSenses.length > 0 && (
        <div>
          <div className="lr-section-title">常见其他义项对比</div>
          <div className="lr-tag-row" style={{ marginTop: 4 }}>
            {structured.otherSenses.map((s, idx) => (
              <span key={idx} className="lr-tag">
                {s}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

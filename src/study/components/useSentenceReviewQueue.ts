import { useCallback, useEffect, useRef, useState } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import type { PuzzleType } from '../../shared/types/puzzle';

export interface PendingReviewAttempt {
  optionId: string;
  sentenceId: string;
  solved: boolean;
  puzzleType: PuzzleType;
  hintsUsed: number;
  clientOpId: string;
}

export interface FailedReviewItem {
  attempt: PendingReviewAttempt;
  error: string;
}

export interface UseSentenceReviewQueueOptions {
  onDataChanged?: () => void | Promise<void>;
  onRecordReview?: (
    sentenceId: string,
    solved: boolean,
    puzzleType: PuzzleType,
    hintsUsed: number,
  ) => Promise<void>;
}

export function useSentenceReviewQueue({
  onDataChanged,
  onRecordReview,
}: UseSentenceReviewQueueOptions = {}) {
  const [failedReviews, setFailedReviews] = useState<FailedReviewItem[]>([]);
  const [savingOpIds, setSavingOpIds] = useState<string[]>([]);
  const mountedRef = useRef(true);
  const inFlightReviewOpsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submitReview = useCallback(
    async (attempt: PendingReviewAttempt): Promise<void> => {
      const opId = attempt.clientOpId;
      if (inFlightReviewOpsRef.current.has(opId)) return;
      inFlightReviewOpsRef.current.add(opId);
      if (mountedRef.current) {
        setSavingOpIds((prev) => (prev.includes(opId) ? prev : [...prev, opId]));
      }
      try {
        if (onRecordReview) {
          await onRecordReview(
            attempt.sentenceId,
            attempt.solved,
            attempt.puzzleType,
            attempt.hintsUsed,
          );
        } else {
          await sendBgMessage({
            type: 'RECORD_SENTENCE_REVIEW',
            sentenceId: attempt.sentenceId,
            solved: attempt.solved,
            puzzleType: attempt.puzzleType,
            hintsUsed: attempt.hintsUsed,
            clientOpId: opId,
          });
          if (mountedRef.current) {
            await onDataChanged?.();
          }
        }
        if (!mountedRef.current) return;
        setFailedReviews((prev) => prev.filter((item) => item.attempt.clientOpId !== opId));
      } catch (err) {
        if (!mountedRef.current) return;
        const message =
          err instanceof Error && err.message ? err.message : '复习记录保存失败，请点击重试。';
        setFailedReviews((prev) => {
          const exists = prev.some((item) => item.attempt.clientOpId === opId);
          if (exists) {
            return prev.map((item) =>
              item.attempt.clientOpId === opId ? { attempt, error: message } : item,
            );
          }
          return [...prev, { attempt, error: message }];
        });
      } finally {
        inFlightReviewOpsRef.current.delete(opId);
        if (mountedRef.current) {
          setSavingOpIds((prev) => prev.filter((id) => id !== opId));
        }
      }
    },
    [onDataChanged, onRecordReview],
  );

  const dismissFailedReview = useCallback((clientOpId: string) => {
    setFailedReviews((prev) => prev.filter((item) => item.attempt.clientOpId !== clientOpId));
  }, []);

  return {
    failedReviews,
    savingOpIds,
    submitReview,
    dismissFailedReview,
  };
}

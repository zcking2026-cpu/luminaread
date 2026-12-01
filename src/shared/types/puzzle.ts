export type PuzzleType = 'structure' | 'nuance' | 'pivot';

export interface PuzzleOption {
  id: string;
  label: string;
  explanation: string;
}

export interface SentencePuzzle {
  puzzleId: string;
  sentenceId: string;
  type: PuzzleType;
  prompt: string;
  displaySentence: string;
  options: PuzzleOption[];
  correctOptionId: string;
  hints: [string, string, string]; // 3-level progressive non-punitive clues
  walkthrough: string;
}

export interface WordEncounterChoice {
  id: string;
  meaning: string;
  isCorrect: boolean;
  distinctionNote: string;
}

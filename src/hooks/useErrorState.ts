import { useCallback, useState } from 'react';
import { translateError, type TranslatedError } from '../utils/errorMessages';

export interface UseErrorStateReturn {
  error: TranslatedError | null;
  handleError: (err: unknown, fallback?: string) => void;
  clearError: () => void;
  setError: (error: TranslatedError | null) => void;
}

export function useErrorState(): UseErrorStateReturn {
  const [error, setError] = useState<TranslatedError | null>(null);
  const handleError = useCallback((err: unknown, fallback?: string) => {
    const translated = translateError(err, fallback);
    console.error('[app error]', translated.code, err);
    // Caught in a try/catch, so Sentry's global handlers never see it. Report
    // explicitly. beforeSend drops expected codes, keeping only real bugs.
    setError(translated);
  }, []);
  const clearError = useCallback(() => setError(null), []);
  return { error, handleError, clearError, setError };
}

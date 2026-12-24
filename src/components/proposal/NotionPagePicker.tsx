import { useEffect, useState } from 'react';
import { useAction } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { Button, Card, Field, FieldLabel, Input, ListRow, Row, Stack, Text } from '../../ui';

// Notion parent-page picker (issue #208 Phase 3). Notion pages are hierarchical
// and a shared parent exposes its whole subtree, so a flat dropdown is unusable
// at any real scale. Instead: a typeahead over Notion's search (empty query =
// most-recently-edited pages, so the initial list stays small), plus a
// paste-a-page-link fallback for pages that are hard to find by title. Mirrors
// how established integrations (typeahead) and Zapier (paste-the-id) do it.

export function NotionPagePicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (id: string, title: string) => void;
}) {
  const search = useAction(api.integrations.listNotionTargets);
  const resolvePage = useAction(api.integrations.resolveNotionPage);

  const [selectedTitle, setSelectedTitle] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Array<{ id: string; title: string }>>([]);
  const [loading, setLoading] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteInput, setPasteInput] = useState('');
  const [pasteBusy, setPasteBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const selected = !!value && !!selectedTitle;

  // Debounced search. Runs while no page is selected (incl. on mount, empty
  // query → recent pages). A stale-guard drops out-of-order responses.
  useEffect(() => {
    if (selected) return;
    let cancelled = false;
    const t = setTimeout(() => {
      setLoading(true);
      search({ query: query.trim() || undefined })
        .then((r) => {
          if (!cancelled) setResults(r.pages);
        })
        .catch(() => {
          if (!cancelled) setResults([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [query, selected, search]);

  const pick = (id: string, title: string) => {
    setSelectedTitle(title);
    onChange(id, title);
  };

  const clearSelection = () => {
    setSelectedTitle('');
    onChange('', '');
    setResults([]);
    setQuery('');
  };

  const submitPaste = async () => {
    if (!pasteInput.trim() || pasteBusy) return;
    setPasteBusy(true);
    clearError();
    try {
      const res = await resolvePage({ input: pasteInput.trim() });
      pick(res.id, res.title);
      setPasteOpen(false);
      setPasteInput('');
    } catch (e) {
      handleError(e, 'Could not resolve that page');
    } finally {
      setPasteBusy(false);
    }
  };

  if (selected) {
    return (
      <Stack gap={1.5}>
        <FieldLabel>Notion parent page</FieldLabel>
        <Card tone="quiet" paddingX={3} paddingY={2.5}>
          <Row justify="between" gap={3}>
            <Text truncate>
              <Text tone="success">✓</Text> {selectedTitle}
            </Text>
            <Stack noShrink>
              <Button size="sm" onClick={clearSelection}>
                Change
              </Button>
            </Stack>
          </Row>
        </Card>
      </Stack>
    );
  }

  return (
    <Field label="Notion parent page">
      <Input
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search your Notion pages…"
        autoComplete="off"
      />
      <Card tone="outline" padding={0} maxHeight={200}>
        {loading ? (
          <Message>Searching…</Message>
        ) : results.length === 0 ? (
          <Message>
            {query.trim()
              ? 'No matching pages.'
              : 'No shared pages yet — share a page with the Statecraft integration (page ⋯ → Connections), or paste a link below.'}
          </Message>
        ) : (
          <Stack>
            {results.map((p) => (
              <ListRow key={p.id} asChild>
                <button type="button" onClick={() => pick(p.id, p.title)}>
                  <Text truncate size="base">{p.title}</Text>
                </button>
              </ListRow>
            ))}
          </Stack>
        )}
      </Card>

      {pasteOpen ? (
        <Row gap={2} wrap>
          <Stack grow minWidth={220}>
            <Input
              type="text"
              value={pasteInput}
              onChange={(e) => setPasteInput(e.target.value)}
              placeholder="https://www.notion.so/…"
              autoComplete="off"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submitPaste();
                }
              }}
            />
          </Stack>
          <Button onClick={submitPaste} disabled={pasteBusy || !pasteInput.trim()}>
            {pasteBusy ? 'Checking…' : 'Use'}
          </Button>
        </Row>
      ) : (
        <Row>
          <Button variant="link" size="sm" onClick={() => setPasteOpen(true)}>
            or paste a page link
          </Button>
        </Row>
      )}

      {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
    </Field>
  );
}

function Message({ children }: { children: React.ReactNode }) {
  return (
    <Stack paddingX={3} paddingY={2.5}>
      <Text size="sm" tone="secondary">
        {children}
      </Text>
    </Stack>
  );
}
